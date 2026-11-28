import { AuthRequest } from '../middleware/auth';
import { ITranscriptionQuality, SummaryTemplate } from '../models/Meeting';
import { Response } from 'express';
import { sendSuccess, sendError } from '../utils/responses';
import { Meeting } from '../models/Meeting';
import { TranscriptionFeedback } from '../models/TranscriptionFeedback';
import { ActionItem } from '../models/ActionItem';
import { User } from '../models/User';
import { WorkspaceMember, WorkspaceProject, WorkspaceSharingPolicy } from '../models/Workspace';
import { Types } from 'mongoose';
import { logger } from '../utils/logger';
import { getCurrentMonthKey } from '../middleware/subscriptionMiddleware';
import { transcribeInChunks, diarizeRecording } from '../services/transcriptionService';
import { summarizeTranscript } from '../services/summarizationService';
import { uploadAudioToCloudinary, deleteAudioFromCloudinary } from '../services/cloudinaryService';
import { sendMeetingProcessedEmail, sendMeetingFailedEmail, sendMeetingDeletedEmail, sendAccountStatusEmail } from '../services/emailService';
import { sendTranscriptionStartedNotification, sendMeetingProcessedNotification, sendMeetingFailedNotification } from '../services/pushNotificationService';
import fs from 'fs';
import { Readable } from 'stream';
import { FREE_PLAN_LIMITS } from '../utils/constants';
import { releaseMonthlyMeetingSlot } from '../middleware/subscriptionMiddleware';
import { incrementMetric, recordDuration } from '../utils/metrics';
import { enqueueMeetingProcessing } from '../services/processingQueueService';

// ============================================
// NOTE: ffmpeg import removed — preprocessAudio
// function is no longer used anywhere in this
// file. transcribeInChunks handles all audio
// directly from Cloudinary URLs on Groq's
// servers with zero local RAM cost on Render.
// ============================================

// ============================================
// Transcription quality scorer
// Returns a 0–100 score + label + hallucination
// flag with a human-readable cause note.
// ============================================
const scoreTranscription = (transcript: string): ITranscriptionQuality => {
  const words = transcript.trim().split(/\s+/).filter(Boolean);
  const sentences = transcript.split(/[.!?]+/).map(s => s.trim()).filter(Boolean);

  let score = 100;
  let hallucinationDetected = false;
  let hallucinationNote: string | undefined;

  // --- Signal 1: Sentence-level repetition ---
  const frequency: Record<string, number> = {};
  sentences.forEach(s => {
    const normalized = s.toLowerCase().replace(/[^a-z0-9\s]/g, '').trim();
    if (normalized) frequency[normalized] = (frequency[normalized] || 0) + 1;
  });
  const repeatRatio = sentences.length > 0
    ? Math.max(...Object.values(frequency)) / sentences.length
    : 0;

  if (repeatRatio > 0.40) {
    score -= 60;
    hallucinationDetected = true;
    hallucinationNote =
      'Whisper repeated phrases extensively. This is typically caused by background music, long silences, or very low audio volume. Try recording in a quieter environment closer to the microphone.';
  } else if (repeatRatio > 0.20) {
    score -= 30;
    hallucinationDetected = true;
    hallucinationNote =
      'Some repeated phrases were detected. This can happen when there is background noise or periods of silence in the audio.';
  }

  // --- Signal 2: Very short transcript ---
  if (words.length < 50) {
    score -= 20;
    if (!hallucinationNote) {
      hallucinationNote =
        'Very little speech was detected. Ensure the microphone was active and positioned close to the speakers during the recording.';
    }
  }

  // --- Signal 3: Inaudible / music markers ---
  const inaudibleMatches = (transcript.match(/\[INAUDIBLE\]|\[MUSIC\]|\[NOISE\]/gi) || []).length;
  score -= Math.min(inaudibleMatches * 10, 30);

  // --- Signal 4: Non-Latin character dominance ---
  const nonLatinRatio = (transcript.match(/[^\x00-\x7F]/g) || []).length / Math.max(transcript.length, 1);
  if (nonLatinRatio > 0.30) score -= 15;

  score = Math.max(0, Math.min(100, score));

  let label: ITranscriptionQuality['label'];
  if (score >= 85) label = 'excellent';
  else if (score >= 65) label = 'good';
  else if (score >= 40) label = 'fair';
  else label = 'poor';

  return { score, label, hallucinationDetected, hallucinationNote };
};

const buildTranscriptSegments = (transcript: string, durationSeconds: number) => {
  const turns = transcript.split('\n').map(line => line.trim()).filter(Boolean).map(line => {
    const match = line.match(/^(Speaker\s+\d+):\s*(.+)$/i);
    return { speaker: match?.[1] || 'Speaker 1', text: match?.[2] || line };
  });
  const totalCharacters = turns.reduce((total, turn) => total + turn.text.length, 0) || 1;
  let consumedCharacters = 0;
  return turns.map(turn => {
    const startSeconds = (consumedCharacters / totalCharacters) * durationSeconds;
    consumedCharacters += turn.text.length;
    return {
      ...turn,
      startSeconds: Math.round(startSeconds),
      endSeconds: Math.round((consumedCharacters / totalCharacters) * durationSeconds),
    };
  });
};

const normalizeSummaryTemplate = (value: unknown): SummaryTemplate => {
  const templates: SummaryTemplate[] = ['standard', 'standup', 'client', 'interview', 'brainstorm'];
  return typeof value === 'string' && templates.includes(value as SummaryTemplate)
    ? value as SummaryTemplate
    : 'standard';
};

const syncGeneratedActionItems = async (userId: any, meetingId: any, actionItems: string[]): Promise<void> => {
  await ActionItem.deleteMany({ userId, meetingId, generated: true });
  const uniqueItems = [...new Set(actionItems.map(item => item.trim()).filter(Boolean))];
  if (uniqueItems.length > 0) {
    await ActionItem.insertMany(uniqueItems.map(title => ({ userId, meetingId, title, owner: 'Me', priority: 'medium', status: 'open', generated: true })));
  }
};

// ============================================
// preprocessAudio REMOVED
// Previously converted MP4 → WAV which made
// files ~10x larger and pushed them over
// Groq's 25MB API limit, crashing Render's
// free tier mid-transcription.
// transcribeInChunks handles large files by
// splitting into compressed MP4 chunks and
// sending each to Groq's servers directly.
// ============================================

const getStrategicAlertHighlights = (summary: {
  actionItems?: string[];
  keyDecisions?: string[];
  riskSignals?: string[];
}, preferences?: any): string[] => {
  const alertPreferences = preferences?.strategicAlerts || {};
  const highlights: string[] = [];

  if (alertPreferences.decisions !== false) {
    highlights.push(...(summary.keyDecisions || []));
  }

  if (alertPreferences.actions !== false) {
    highlights.push(...(summary.actionItems || []));
  }

  if (alertPreferences.risks !== false) {
    highlights.push(...(summary.riskSignals || []));
  }

  return highlights.slice(0, 5);
};

const isProUser = (user: any): boolean => {
  return Boolean(user && user.subscription?.plan === 'pro' && user.subscription?.status === 'active');
};

type WorkspaceMeetingContext = {
  workspaceId: Types.ObjectId | null;
  projectId: Types.ObjectId | null;
  sharingPolicy: WorkspaceSharingPolicy;
};

const getWorkspaceMeetingContext = async (
  userId: Types.ObjectId,
  workspaceIdValue: unknown,
  projectIdValue: unknown,
  sharingPolicyValue: unknown
): Promise<WorkspaceMeetingContext> => {
  if (!workspaceIdValue) {
    return { workspaceId: null, projectId: null, sharingPolicy: 'private' };
  }

  const workspaceId = String(workspaceIdValue);
  if (!Types.ObjectId.isValid(workspaceId)) {
    throw new Error('Invalid workspace.');
  }

  const membership = await WorkspaceMember.findOne({ workspaceId, userId, status: 'active' });
  if (!membership || membership.role === 'viewer') {
    throw new Error('You do not have permission to add meetings to this workspace.');
  }

  const sharingPolicy: WorkspaceSharingPolicy = ['private', 'workspace', 'shared'].includes(String(sharingPolicyValue))
    ? String(sharingPolicyValue) as WorkspaceSharingPolicy
    : 'private';
  let projectId: Types.ObjectId | null = null;
  if (projectIdValue) {
    const projectIdString = String(projectIdValue);
    if (!Types.ObjectId.isValid(projectIdString) || !await WorkspaceProject.exists({ _id: projectIdString, workspaceId })) {
      throw new Error('The selected project does not belong to this workspace.');
    }
    projectId = new Types.ObjectId(projectIdString);
  }

  return { workspaceId: new Types.ObjectId(workspaceId), projectId, sharingPolicy };
};

const getVisibleMeetingFilter = async (userId: Types.ObjectId) => {
  const memberships = await WorkspaceMember.find({ userId, status: 'active' }).select('workspaceId').lean();
  const workspaceIds = memberships.map(member => member.workspaceId);
  return {
    $or: [
      { userId },
      ...(workspaceIds.length > 0 ? [{ workspaceId: { $in: workspaceIds }, sharingPolicy: 'workspace' }] : []),
    ],
  };
};

// Container metadata can be fractions of a second longer than the requested recorder
// duration. This tolerance prevents rejecting an otherwise valid 30-minute recording.
const RECORDING_DURATION_TOLERANCE_SECONDS = 2;

const getAccessibleHistoryFilter = (user: any) => {
  if (isProUser(user)) {
    return {};
  }

  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - FREE_PLAN_LIMITS.transcriptRetentionDays);
  return { createdAt: { $gte: cutoff } };
};

const sanitizeMeetingForPlan = (meeting: any, proUser: boolean) => {
  const plainMeeting = typeof meeting?.toObject === 'function' ? meeting.toObject() : meeting;
  // Audio is always served through authenticated endpoints. Do not expose the
  // storage URL in a meeting payload, where it could be copied outside the app.
  const { audioUrl, audioPublicId, ...meetingWithoutAudioUrl } = plainMeeting;

  if (proUser) {
    return meetingWithoutAudioUrl;
  }

  const { rawTranscript, actionItems, keyDecisions, riskSignals, ...rest } = meetingWithoutAudioUrl;
  return {
    ...rest,
    rawTranscript: '',
    actionItems: [],
    keyDecisions: [],
    riskSignals: [],
  };
};

const getAccessibleMeetingAudio = async (req: AuthRequest) => {
  const user = await User.findOne({ clerkId: req.clerkId });
  if (!user) return { user: null, meeting: null };
  const historyFilter = getAccessibleHistoryFilter(user);
  const visibilityFilter = await getVisibleMeetingFilter(user._id);
  const meeting = await Meeting.findOne({ _id: req.params.id, ...visibilityFilter, ...historyFilter });
  return { user, meeting };
};

const streamMeetingAudio = async (meeting: any, res: Response, disposition: 'inline' | 'attachment'): Promise<void> => {
  if (!meeting.audioUrl) {
    sendError(res, 'NO_AUDIO_URL', 'Audio is not available for this meeting.', 404);
    return;
  }
  const source = await fetch(meeting.audioUrl);
  if (!source.ok || !source.body) throw new Error(`Audio storage request failed (${source.status}).`);
  res.setHeader('Content-Type', source.headers.get('content-type') || 'audio/mp4');
  const contentLength = source.headers.get('content-length');
  if (contentLength) res.setHeader('Content-Length', contentLength);
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('Content-Disposition', `${disposition}; filename="memovoice-meeting-audio.m4a"`);
  Readable.fromWeb(source.body as any).pipe(res);
};

export const playMeetingAudio = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { user, meeting } = await getAccessibleMeetingAudio(req);
    if (!user) return sendError(res, 'USER_NOT_FOUND', 'User not found', 404);
    if (!meeting) return sendError(res, 'MEETING_NOT_FOUND', 'Meeting not found', 404);
    await streamMeetingAudio(meeting, res, 'inline');
  } catch (error) {
    logger.error({ error, meetingId: req.params.id }, 'Failed to stream meeting audio');
    if (!res.headersSent) sendError(res, 'AUDIO_STREAM_FAILED', 'Could not play this audio right now.', 502);
  }
};

export const downloadMeetingAudio = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { user, meeting } = await getAccessibleMeetingAudio(req);
    if (!user) return sendError(res, 'USER_NOT_FOUND', 'User not found', 404);
    if (!isProUser(user)) return sendError(res, 'PRO_REQUIRED', 'Audio sharing is available on Pro.', 403);
    if (!meeting) return sendError(res, 'MEETING_NOT_FOUND', 'Meeting not found', 404);
    await streamMeetingAudio(meeting, res, 'attachment');
  } catch (error) {
    logger.error({ error, meetingId: req.params.id }, 'Failed to download meeting audio');
    if (!res.headersSent) sendError(res, 'AUDIO_DOWNLOAD_FAILED', 'Could not prepare this audio for sharing.', 502);
  }
};

// Create a new meeting
export const createMeeting = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const clerkId = req.clerkId;
    if (!clerkId) {
      sendError(res, 'AUTH_ERROR', 'Authentication required', 401);
      return;
    }
    const { title, rawTranscript, duration, workspaceId, projectId, sharingPolicy } = req.body;
    const summaryTemplate = normalizeSummaryTemplate(req.body.summaryTemplate);

    if (!title) {
      sendError(res, 'MISSING_DATA', 'Title is required');
      return;
    }

    let user = await User.findOne({ clerkId });
    if (!user) {
      const email = req.body.email;
      if (!email) {
        sendError(res, 'MISSING_EMAIL', 'Email is required when creating account for the first time');
        return;
      }
      user = new User({
        clerkId,
        email,
        subscription: {
          plan: 'free',
          status: 'inactive'
        },
        meetingCount: 0,
      });
      await user.save();
    }

    const proUser = isProUser(user);
    let workspaceContext: WorkspaceMeetingContext;
    try {
      workspaceContext = await getWorkspaceMeetingContext(user._id, workspaceId, projectId, sharingPolicy);
    } catch (error: any) {
      sendError(res, 'WORKSPACE_ACCESS_DENIED', error.message || 'Invalid workspace assignment.', 403);
      return;
    }

    const initialStatus = proUser && (rawTranscript || req.body.summary) ? 'completed' : 'processing';
    const meeting = new Meeting({
      userId: user._id,
      ...workspaceContext,
      title,
      rawTranscript: proUser ? rawTranscript || '' : '',
      summary: proUser ? req.body.summary || '' : '',
      actionItems: proUser ? req.body.actionItems || [] : [],
      keyDecisions: proUser ? req.body.keyDecisions || [] : [],
      riskSignals: proUser ? req.body.riskSignals || [] : [],
      summaryTemplate,
      durationSeconds: duration || 0,
      audioUrl: req.body.audioUrl || '',
      tags: req.body.tags || [],
      status: initialStatus,
      processingStartedAt: initialStatus === 'processing' ? new Date() : undefined,
      processingCompletedAt: initialStatus === 'completed' ? new Date() : undefined,
    });

    await meeting.save();

    if (initialStatus === 'completed') {
      user.meetingCount = (user.meetingCount || 0) + 1;
      await user.save();
    } else if (!proUser && req.meetingUsageMonthKey) {
      await releaseMonthlyMeetingSlot(clerkId, req.meetingUsageMonthKey);
    }

    logger.info({ clerkId, meetingId: meeting._id }, 'Meeting created via direct POST');
    console.log(`[DEBUGGER] Meeting created directly: ${meeting._id}`);
    sendSuccess(res, { meeting }, 201);
  } catch (error) {
    logger.error({ error }, 'Error creating meeting');
    sendError(res, 'CREATE_ERROR', 'Failed to create meeting', 500);
  }
};

// Full audio processing endpoint
export const processMeeting = async (req: AuthRequest, res: Response): Promise<void> => {
  let localPath = req.file?.path;
  let cloudinaryPublicId: string | null = null;
  const clerkId = req.clerkId;

  try {
    if (!clerkId) {
      sendError(res, 'AUTH_ERROR', 'Authentication required', 401);
      return;
    }

    const { title, durationSeconds, workspaceId, projectId, sharingPolicy } = req.body;
    const summaryTemplate = normalizeSummaryTemplate(req.body.summaryTemplate);

    console.log(`[DEBUGGER] Starting processMeeting for user: ${clerkId}`);
    console.log(`[DEBUGGER] File received: ${req.file?.originalname} (${req.file?.size} bytes)`);
    console.log(`[DEBUGGER] Local file path: ${localPath}`);

    if (!localPath) {
      console.log(`[DEBUGGER] ERROR: No audio file provided`);
      sendError(res, 'MISSING_FILE', 'Audio file is required');
      return;
    }

    if (!fs.existsSync(localPath)) {
      console.log(`[DEBUGGER] ERROR: Uploaded file not found at path: ${localPath}`);
      sendError(res, 'FILE_NOT_FOUND', 'Audio file was not properly saved. Please try again.');
      return;
    }

    // PERMANENT FIX: Step 1 - Upload to Cloudinary IMMEDIATELY
    console.log(`[DEBUGGER] PHASE 1: Uploading audio to Cloudinary immediately...`);
    let uploadResult;
    try {
      uploadResult = await uploadAudioToCloudinary(localPath);
      cloudinaryPublicId = uploadResult.publicId;
      console.log('[DEBUGGER] Cloudinary upload succeeded');
    } catch (uploadError) {
      console.error('[DEBUGGER] Cloudinary upload failed:', uploadError instanceof Error ? uploadError.message : 'Unknown error');
      if (localPath && fs.existsSync(localPath)) {
        fs.unlinkSync(localPath);
      }
      if (req.meetingUsageMonthKey) {
        await releaseMonthlyMeetingSlot(clerkId, req.meetingUsageMonthKey).catch(() => { });
      }
      sendError(res, 'UPLOAD_ERROR', 'Failed to upload audio file', 500);
      return;
    }

    // PERMANENT FIX: Step 2 - Delete local file IMMEDIATELY after Cloudinary upload
    console.log(`[DEBUGGER] PHASE 1b: Deleting local file immediately...`);
    if (localPath && fs.existsSync(localPath)) {
      try {
        fs.unlinkSync(localPath);
        console.log(`[DEBUGGER] Local file deleted. From now on using Cloudinary URL only.`);
      } catch (deleteError) {
        console.error(`[DEBUGGER] WARNING: Failed to delete local file: ${localPath}`, deleteError);
      }
    }

    const user = await User.findOne({ clerkId });
    if (!user) {
      console.log(`[DEBUGGER] ERROR: User not found in database: ${clerkId}`);
      if (cloudinaryPublicId) {
        await deleteAudioFromCloudinary(cloudinaryPublicId).catch(() => { });
      }
      if (req.meetingUsageMonthKey) {
        await releaseMonthlyMeetingSlot(clerkId, req.meetingUsageMonthKey).catch(() => { });
      }
      sendError(res, 'USER_NOT_FOUND', 'User record not found. Please sync user first.');
      return;
    }

    const fileSizeMB = (req.file?.size || 0) / (1024 * 1024);
    console.log(`[DEBUGGER] File size: ${fileSizeMB} MB`);

    const uploadedDurationSeconds = uploadResult.durationSeconds;
    if (!isProUser(user)) {
      const allowedDurationSeconds = FREE_PLAN_LIMITS.maxRecordingSeconds;
      const exceedsDurationLimit =
        uploadedDurationSeconds === null ||
        uploadedDurationSeconds > allowedDurationSeconds + RECORDING_DURATION_TOLERANCE_SECONDS;

      if (exceedsDurationLimit) {
        logger.warn(
          { clerkId, uploadedDurationSeconds, allowedDurationSeconds },
          'Rejected free-plan recording that exceeded or lacked verifiable duration metadata'
        );
        await deleteAudioFromCloudinary(uploadResult.publicId).catch(() => { });
        if (req.meetingUsageMonthKey) {
          await releaseMonthlyMeetingSlot(clerkId, req.meetingUsageMonthKey).catch(() => { });
        }
        sendError(
          res,
          'RECORDING_DURATION_LIMIT_REACHED',
          `Free recordings are limited to ${Math.floor(allowedDurationSeconds / 60)} minutes. Upgrade to Pro for unlimited recording length.`,
          403
        );
        return;
      }
    }

    let workspaceContext: WorkspaceMeetingContext;
    try {
      workspaceContext = await getWorkspaceMeetingContext(user._id, workspaceId, projectId, sharingPolicy);
    } catch (error: any) {
      await deleteAudioFromCloudinary(uploadResult.publicId).catch(() => { });
      if (req.meetingUsageMonthKey) {
        await releaseMonthlyMeetingSlot(clerkId, req.meetingUsageMonthKey).catch(() => { });
      }
      sendError(res, 'WORKSPACE_ACCESS_DENIED', error.message || 'Invalid workspace assignment.', 403);
      return;
    }

    const processingMeeting = new Meeting({
      userId: user._id,
      ...workspaceContext,
      title: title || 'New Recording',
      rawTranscript: '',
      summary: '',
      actionItems: [],
      keyDecisions: [],
      riskSignals: [],
      summaryTemplate,
      durationSeconds: uploadedDurationSeconds ?? (Number(durationSeconds) || 0),
      audioUrl: uploadResult.url,
      audioPublicId: uploadResult.publicId,
      audioSizeMB: fileSizeMB,
      recordingConsent: req.body.consentAcknowledgedAt
        ? {
            acknowledgedAt: new Date(req.body.consentAcknowledgedAt),
            policyVersion: String(req.body.consentPolicyVersion || '2026-10'),
          }
        : undefined,
      status: 'processing',
      processingStartedAt: new Date(),
    });

    await processingMeeting.save();
    user.storageUsedMB = (user.storageUsedMB || 0) + fileSizeMB;
    await user.save();

    await enqueueMeetingProcessing(processingMeeting._id, user._id, req.meetingUsageMonthKey);
    sendSuccess(res, { meeting: processingMeeting }, 202);
    // Kept only as a temporary emergency fallback while deployments roll out the durable worker.
    if (process.env.ENABLE_LEGACY_PROCESSOR !== 'true') return;

    // Background processing: transcribe, summarize, update meeting
    (async () => {
      const processingStartedAt = Date.now();
      const canSendEmails = user.preferences?.notificationsEnabled ?? true;
      const canSendPush = user.preferences?.pushNotificationsEnabled ?? true;

      if (canSendPush && user.expoPushToken) {
        sendTranscriptionStartedNotification(user.expoPushToken, title).catch(err => {
          logger.warn({ error: err }, 'Failed to send transcription started notification');
        });
      }

      try {
        console.log(`[DEBUGGER] BACKGROUND: Transcribing meeting ${processingMeeting._id}`);

        // ============================================
        // transcribeInChunks sends Cloudinary URL 
        // directly to Groq — no local preprocessing.
        // Handles large files by splitting into
        // 10 minute compressed MP4 chunks.
        // Zero RAM cost on Render free tier.
        // ============================================
        const rawTranscript = await transcribeInChunks(uploadResult.url, user.preferences?.language);

        if (!rawTranscript || rawTranscript.trim().length === 0) {
          throw new Error('Empty transcript');
        }

        console.log(`[DEBUGGER] BACKGROUND: Transcription complete (${processingMeeting._id}), length: ${rawTranscript.length} chars`);

        // Score the transcription quality
        const quality = scoreTranscription(rawTranscript);
        console.log(`[DEBUGGER] BACKGROUND: Transcription quality: ${quality.score}/100 (${quality.label})`);

        // If quality is 'poor' due to severe hallucination, abort early
        if (quality.label === 'poor' && quality.hallucinationDetected) {
          throw new Error(
            quality.hallucinationNote ||
            'We could not accurately transcribe this recording. This is usually caused by poor audio quality. Please try again in a quieter environment closer to the phone.'
          );
        }

        // ============================================
        // AI Speaker Diarization
        // Passes raw transcript through Groq Llama to
        // infer speaker changes and add Speaker labels.
        // Zero cost — uses existing Groq API key.
        // Falls back to raw transcript on any error.
        // ============================================
        console.log(`[DEBUGGER] BACKGROUND: Running AI speaker diarization (${processingMeeting._id})...`);
        const diarizedTranscript = await diarizeRecording(uploadResult.url, rawTranscript);
        const transcript = diarizedTranscript.transcript;
        console.log(`[DEBUGGER] BACKGROUND: Diarization complete (${processingMeeting._id}), length: ${transcript.length} chars`);

        console.log(`[DEBUGGER] BACKGROUND: Summarizing meeting ${processingMeeting._id}`);
        const aiAnalysis = await summarizeTranscript(transcript, {
          language: user.preferences?.language,
          strategicAlerts: user.preferences?.strategicAlerts,
          template: processingMeeting.summaryTemplate,
        });

        console.log(`[DEBUGGER] BACKGROUND: AI summary complete (${processingMeeting._id})`);

        processingMeeting.rawTranscript = transcript;
        processingMeeting.transcriptSegments = diarizedTranscript.segments.length
          ? diarizedTranscript.segments
          : buildTranscriptSegments(transcript, processingMeeting.durationSeconds || 0);
        processingMeeting.summary = aiAnalysis.summary;
        processingMeeting.actionItems = aiAnalysis.actionItems;
        if (isProUser(user)) {
          await syncGeneratedActionItems(user._id, processingMeeting._id, aiAnalysis.actionItems);
        }
        processingMeeting.keyDecisions = aiAnalysis.keyDecisions;
        processingMeeting.riskSignals = aiAnalysis.riskSignals;
        processingMeeting.language = user.preferences?.language || 'en';
        processingMeeting.title = title || aiAnalysis.title || processingMeeting.title;
        processingMeeting.status = 'completed';
        processingMeeting.processingCompletedAt = new Date();
        processingMeeting.transcriptionQuality = quality;
        await processingMeeting.save();
        incrementMetric('meeting_processing_total', { outcome: 'completed' });
        recordDuration('meeting_processing_duration_ms', Date.now() - processingStartedAt, { outcome: 'completed' });

        user.meetingCount = (user.meetingCount || 0) + 1;
        await user.save();

        const proUser = isProUser(user);
        const strategicHighlights = proUser ? getStrategicAlertHighlights(aiAnalysis, user.preferences) : [];

        if (canSendPush && user.expoPushToken) {
          sendMeetingProcessedNotification(
            user.expoPushToken,
            processingMeeting.title || 'Meeting',
            proUser ? aiAnalysis.summary : undefined,
            strategicHighlights
          ).catch(err => {
            logger.warn({ error: err }, 'Failed to send meeting processed notification');
          });
        }

        if (canSendEmails) {
          await sendMeetingProcessedEmail(
            user.email,
            user.name || user.email.split('@')[0] || 'there',
            processingMeeting.title || 'Meeting',
            aiAnalysis.summary,
            strategicHighlights,
            proUser ? 'pro' : 'free'
          ).catch(err => {
            logger.warn({ error: err }, 'Failed to send meeting processed email');
          });
        }
      } catch (bgError: any) {
        console.error(`[DEBUGGER] BACKGROUND: Processing failed for ${processingMeeting._id}:`);
        console.error(`[DEBUGGER] BACKGROUND: Error message:`, bgError.message || bgError);
        console.error(`[DEBUGGER] BACKGROUND: Error stack:`, bgError.stack);

        processingMeeting.status = 'failed';
        processingMeeting.processingError = String(bgError.message || bgError);
        processingMeeting.processingCompletedAt = new Date();
        await processingMeeting.save().catch(() => { });
        incrementMetric('meeting_processing_total', { outcome: 'failed' });
        recordDuration('meeting_processing_duration_ms', Date.now() - processingStartedAt, { outcome: 'failed' });

        if (req.meetingUsageMonthKey) {
          await releaseMonthlyMeetingSlot(clerkId, req.meetingUsageMonthKey).catch(() => { });
        }

        if (user) {
          if (user.expoPushToken) {
            sendMeetingFailedNotification(user.expoPushToken, title || 'Meeting', bgError.message || 'Processing failed').catch(() => { });
          }
          if (user.preferences?.notificationsEnabled) {
            sendMeetingFailedEmail(user.email, user.name || user.email.split('@')[0] || 'there', title || 'Meeting', bgError.message || 'Processing failed').catch(() => { });
          }
        }
      }
    })();

    // Kept only as a temporary emergency fallback while deployments roll out the durable worker.
    if (process.env.ENABLE_LEGACY_PROCESSOR !== 'true') return;
  } catch (error: any) {
    console.error('[DEBUGGER] FATAL ERROR in processMeeting:', error instanceof Error ? error.message : 'Unknown error');
    logger.error({ error, clerkId }, 'Error processing meeting');

    const user = await User.findOne({ clerkId }).catch(() => null);
    if (user) {
      const canSendEmails = user.preferences?.notificationsEnabled ?? true;
      const canSendPush = user.preferences?.pushNotificationsEnabled ?? true;

      if (canSendPush && user.expoPushToken) {
        sendMeetingFailedNotification(user.expoPushToken, 'Unknown Meeting', error.message).catch(() => { });
      }
      if (canSendEmails) {
        await sendMeetingFailedEmail(
          user.email,
          user.name || user.email.split('@')[0] || 'there',
          'Meeting Processing',
          error.message || 'An unexpected error occurred during processing'
        ).catch(() => { });
      }
    }

    if (req.meetingUsageMonthKey) {
      await releaseMonthlyMeetingSlot(clerkId!, req.meetingUsageMonthKey).catch(() => { });
    }

    if (cloudinaryPublicId) {
      console.log(`[DEBUGGER] Cleaning up Cloudinary: ${cloudinaryPublicId}`);
      await deleteAudioFromCloudinary(cloudinaryPublicId).catch(cleanupErr => {
        console.error(`[DEBUGGER] WARNING: Failed to clean up Cloudinary:`, cleanupErr);
      });
    }

    if (localPath && fs.existsSync(localPath)) {
      try {
        fs.unlinkSync(localPath);
      } catch (deleteErr) {
        console.error(`[DEBUGGER] WARNING: Failed to clean up local file:`, deleteErr);
      }
    }

    sendError(res, 'PROCESSING_ERROR', error.message || 'Failed to process meeting', 500);
  }
};

export const getMeetings = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const clerkId = req.clerkId;
    const { page = 1, limit = 10 } = req.query;

    const skip = ((Number(page) - 1) * Number(limit));

    const user = await User.findOne({ clerkId });
    if (!user) {
      sendError(res, 'USER_NOT_FOUND', 'User not found', 404);
      return;
    }

    const historyFilter = getAccessibleHistoryFilter(user);
    const proUser = isProUser(user);
    const visibilityFilter = await getVisibleMeetingFilter(user._id);

    const meetings = await Meeting.find({ ...visibilityFilter, ...historyFilter })
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(Number(limit));

    const total = await Meeting.countDocuments({ ...visibilityFilter, ...historyFilter });

    sendSuccess(res, { meetings: meetings.map((meeting) => sanitizeMeetingForPlan(meeting, proUser)), total, page, limit });
  } catch (error) {
    logger.error({ error }, 'Error fetching meetings');
    sendError(res, 'FETCH_ERROR', 'Failed to fetch meetings', 500);
  }
};

export const getMeetingById = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const clerkId = req.clerkId;

    const user = await User.findOne({ clerkId });
    if (!user) {
      sendError(res, 'USER_NOT_FOUND', 'User not found', 404);
      return;
    }

    const historyFilter = getAccessibleHistoryFilter(user);
    const proUser = isProUser(user);
    const visibilityFilter = await getVisibleMeetingFilter(user._id);

    const meeting = await Meeting.findOne({ _id: id, ...visibilityFilter, ...historyFilter });

    if (!meeting) {
      sendError(res, 'MEETING_NOT_FOUND', 'Meeting not found', 404);
      return;
    }

    sendSuccess(res, { meeting: sanitizeMeetingForPlan(meeting, proUser) });
  } catch (error) {
    logger.error({ error }, 'Error fetching meeting');
    sendError(res, 'FETCH_ERROR', 'Failed to fetch meeting', 500);
  }
};

export const updateMeeting = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const clerkId = req.clerkId;
    const { title, tags, summary, rawTranscript, actionItems, keyDecisions, riskSignals } = req.body;

    const user = await User.findOne({ clerkId });
    if (!user) {
      sendError(res, 'USER_NOT_FOUND', 'User not found', 404);
      return;
    }

    const historyFilter = getAccessibleHistoryFilter(user);

    const meeting = await Meeting.findOneAndUpdate(
      { _id: id, userId: user._id, ...historyFilter },
      { title, tags, summary, rawTranscript, actionItems, keyDecisions, riskSignals },
      { returnDocument: 'after' }
    );

    if (!meeting) {
      sendError(res, 'MEETING_NOT_FOUND', 'Meeting not found', 404);
      return;
    }

    sendSuccess(res, { meeting });
  } catch (error) {
    logger.error({ error }, 'Error updating meeting');
    sendError(res, 'UPDATE_ERROR', 'Failed to update meeting', 500);
  }
};

export const submitTranscriptionFeedback = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const user = await User.findOne({ clerkId: req.clerkId });
    const meeting = await Meeting.findOne({ _id: req.params.id, userId: user?._id });
    if (!user || !meeting) {
      sendError(res, 'MEETING_NOT_FOUND', 'Meeting not found', 404);
      return;
    }

    const { category, message } = req.body;
    await TranscriptionFeedback.create({ userId: user._id, meetingId: meeting._id, category, message });
    logger.info({ meetingId: meeting._id, category }, 'Transcription feedback received');
    sendSuccess(res, { message: 'Feedback received' }, 201);
  } catch (error) {
    logger.error({ error, meetingId: req.params.id }, 'Failed to save transcription feedback');
    sendError(res, 'FEEDBACK_ERROR', 'Could not submit feedback', 500);
  }
};

export const getMeetingQuota = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const clerkId = req.clerkId;
    if (!clerkId) {
      sendError(res, 'AUTH_ERROR', 'Authentication required', 401);
      return;
    }

    const user = await User.findOne({ clerkId });
    if (!user) {
      sendError(res, 'USER_NOT_FOUND', 'User not found', 404);
      return;
    }

    const isPro = isProUser(user);
    const monthKey = getCurrentMonthKey();
    const usage = user.monthlyMeetingUsagePeriodKey === monthKey ? (user.monthlyMeetingUsage || 0) : 0;
    const limit = isPro ? Infinity : FREE_PLAN_LIMITS.meetingsPerMonth;
    const remaining = isPro ? Infinity : Math.max(0, limit - usage);

    sendSuccess(res, { quota: { limit, used: usage, remaining, monthKey, isPro } });
  } catch (error) {
    logger.error({ error }, 'Error fetching meeting quota');
    sendError(res, 'QUOTA_ERROR', 'Failed to fetch quota', 500);
  }
};

export const deleteMeeting = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const clerkId = req.clerkId;

    const user = await User.findOne({ clerkId });
    if (!user) {
      sendError(res, 'USER_NOT_FOUND', 'User not found', 404);
      return;
    }

    const historyFilter = getAccessibleHistoryFilter(user);

    const meeting = await Meeting.findOneAndDelete({ _id: id, userId: user._id, ...historyFilter });

    if (!meeting) {
      sendError(res, 'MEETING_NOT_FOUND', 'Meeting not found', 404);
      return;
    }

    if (meeting.audioPublicId) {
      await deleteAudioFromCloudinary(meeting.audioPublicId);
    }

    user.meetingCount = Math.max(0, (user.meetingCount || 1) - 1);
    const sizeToSubtract = meeting.audioSizeMB || 0;
    user.storageUsedMB = Math.max(0, (user.storageUsedMB || sizeToSubtract) - sizeToSubtract);
    await user.save();

    if (user.email) {
      const displayName = user.name || user.email.split('@')[0];
      sendMeetingDeletedEmail(user.email, displayName, meeting.title || 'Meeting').catch(err => {
        logger.warn({ error: err, meetingId: meeting._id }, 'Failed to send meeting deleted email');
      });
    }

    sendSuccess(res, { message: 'Meeting purged and storage recovered' });
  } catch (error) {
    logger.error({ error }, 'Error deleting meeting');
    sendError(res, 'DELETE_ERROR', 'Failed to delete meeting', 500);
  }
};

export const searchMeetings = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const clerkId = req.clerkId;
    const { q } = req.query;

    if (!q || typeof q !== 'string') {
      sendError(res, 'MISSING_QUERY', 'Search query is required');
      return;
    }

    const user = await User.findOne({ clerkId });
    if (!user) {
      sendError(res, 'USER_NOT_FOUND', 'User not found', 404);
      return;
    }

    const historyFilter = getAccessibleHistoryFilter(user);
    const visibilityFilter = await getVisibleMeetingFilter(user._id);

    const meetings = await Meeting.find(
      { ...visibilityFilter, ...historyFilter, $text: { $search: q } },
      { score: { $meta: 'textScore' } }
    ).sort({ score: { $meta: 'textScore' } });

    sendSuccess(res, { meetings: meetings.map((meeting) => sanitizeMeetingForPlan(meeting, isProUser(user))) });
  } catch (error) {
    logger.error({ error }, 'Error searching meetings');
    sendError(res, 'SEARCH_ERROR', 'Failed to search meetings', 500);
  }
};

export const deleteAllMeetings = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const clerkId = req.clerkId;

    const user = await User.findOne({ clerkId });
    if (!user) {
      sendError(res, 'USER_NOT_FOUND', 'User not found', 404);
      return;
    }

    const meetings = await Meeting.find({ userId: user._id });
    const publicIds = meetings.map(m => m.audioPublicId).filter(Boolean) as string[];
    await Promise.all(publicIds.map(id => deleteAudioFromCloudinary(id)));
    await Meeting.deleteMany({ userId: user._id });

    user.meetingCount = 0;
    user.storageUsedMB = 0;
    await user.save();

    if (user.email) {
      const displayName = user.name || user.email.split('@')[0];
      sendAccountStatusEmail(
        user.email,
        displayName,
        'All Meetings Deleted',
        'Your meeting history and associated files have been removed from your account.',
        [
          'All meeting transcripts and summaries have been deleted',
          'Associated audio files have been removed and storage reclaimed',
          'This action is irreversible; contact support if this was done in error',
        ]
      ).catch(err => {
        logger.warn({ error: err, clerkId }, 'Failed to send bulk meetings deleted email');
      });
    }

    sendSuccess(res, { message: 'All institutional memory has been purged' });
  } catch (error) {
    logger.error({ error }, 'Error deleting all meetings');
    sendError(res, 'DELETE_ALL_ERROR', 'Failed to purge data', 500);
  }
};

export const retryMeetingTranscription = async (req: AuthRequest, res: Response): Promise<void> => {
  const { id } = req.params;
  const clerkId = req.clerkId;

  try {
    if (!clerkId) {
      sendError(res, 'AUTH_ERROR', 'Authentication required', 401);
      return;
    }

    const user = await User.findOne({ clerkId });
    if (!user) {
      sendError(res, 'USER_NOT_FOUND', 'User not found', 404);
      return;
    }

    const meeting = await Meeting.findOne({ _id: id, userId: user._id });
    if (!meeting) {
      sendError(res, 'MEETING_NOT_FOUND', 'Meeting not found', 404);
      return;
    }

    if (meeting.status !== 'failed') {
      sendError(res, 'INVALID_STATUS', `Only failed meetings can be retried (current status: ${meeting.status})`, 400);
      return;
    }

    if (!meeting.audioUrl) {
      sendError(res, 'NO_AUDIO_URL', 'No audio URL found for this meeting — the audio file may have been deleted and cannot be recovered.', 400);
      return;
    }

    meeting.status = 'processing';
    meeting.processingError = undefined;
    meeting.rawTranscript = '';
    meeting.summary = '';
    meeting.actionItems = [];
    meeting.keyDecisions = [];
    meeting.riskSignals = [];
    meeting.processingStartedAt = new Date();
    meeting.processingCompletedAt = undefined;
    await meeting.save();

    logger.info({ clerkId, meetingId: meeting._id }, 'Meeting retry requested — starting background transcription');

    await enqueueMeetingProcessing(meeting._id, user._id);
    sendSuccess(res, { meeting }, 202);
    if (process.env.ENABLE_LEGACY_PROCESSOR !== 'true') return;

    (async () => {
      const canSendEmails = user.preferences?.notificationsEnabled ?? true;
      const canSendPush = user.preferences?.pushNotificationsEnabled ?? true;

      if (canSendPush && user.expoPushToken) {
        sendTranscriptionStartedNotification(user.expoPushToken, meeting.title || 'Meeting').catch(() => { });
      }

      try {
        console.log(`[RETRY] Retrying transcription for meeting ${meeting._id}`);

        // ============================================
        // transcribeInChunks sends Cloudinary URL
        // directly to Groq — no local preprocessing.
        // Handles large files by splitting into
        // 10 minute compressed MP4 chunks.
        // Zero RAM cost on Render free tier.
        // ============================================
        const rawTranscript = await transcribeInChunks(meeting.audioUrl, user.preferences?.language);

        if (!rawTranscript || rawTranscript.trim().length === 0) {
          throw new Error('Transcription returned an empty result');
        }

        // Score the transcription quality
        const quality = scoreTranscription(rawTranscript);
        console.log(`[RETRY] Transcription quality: ${quality.score}/100 (${quality.label})`);

        if (quality.label === 'poor' && quality.hallucinationDetected) {
          throw new Error(
            quality.hallucinationNote ||
            'We could not accurately transcribe this recording. This is usually caused by poor audio quality. Please try again in a quieter environment closer to the phone.'
          );
        }

        console.log(`[RETRY] Transcription successful (${meeting._id}), length: ${rawTranscript.length} chars`);

        // ============================================
        // AI Speaker Diarization
        // Passes raw transcript through Groq Llama to
        // infer speaker changes and add Speaker labels.
        // Zero cost — uses existing Groq API key.
        // Falls back to raw transcript on any error.
        // ============================================
        console.log(`[RETRY] Running AI speaker diarization (${meeting._id})...`);
        const diarizedTranscript = await diarizeRecording(meeting.audioUrl, rawTranscript);
        const transcript = diarizedTranscript.transcript;
        console.log(`[RETRY] Diarization complete (${meeting._id}), length: ${transcript.length} chars`);

        const aiAnalysis = await summarizeTranscript(transcript, {
          language: user.preferences?.language,
          strategicAlerts: user.preferences?.strategicAlerts,
          template: meeting.summaryTemplate,
        });

        console.log(`[RETRY] AI summary complete (${meeting._id})`);

        meeting.rawTranscript = transcript;
        meeting.transcriptSegments = diarizedTranscript.segments.length
          ? diarizedTranscript.segments
          : buildTranscriptSegments(transcript, meeting.durationSeconds || 0);
        meeting.summary = aiAnalysis.summary;
        meeting.actionItems = aiAnalysis.actionItems;
        if (isProUser(user)) {
          await syncGeneratedActionItems(user._id, meeting._id, aiAnalysis.actionItems);
        }
        meeting.keyDecisions = aiAnalysis.keyDecisions;
        meeting.riskSignals = aiAnalysis.riskSignals;
        meeting.language = user.preferences?.language || 'en';
        if (!meeting.title || meeting.title === 'New Recording' || meeting.title === 'Untitled Meeting') {
          meeting.title = aiAnalysis.title || meeting.title;
        }
        meeting.status = 'completed';
        meeting.processingCompletedAt = new Date();
        meeting.transcriptionQuality = quality;
        await meeting.save();

        user.meetingCount = (user.meetingCount || 0) + 1;
        await user.save();

        const proUser = isProUser(user);
        const strategicHighlights = proUser ? getStrategicAlertHighlights(aiAnalysis, user.preferences) : [];

        if (canSendPush && user.expoPushToken) {
          sendMeetingProcessedNotification(
            user.expoPushToken,
            meeting.title || 'Meeting',
            proUser ? aiAnalysis.summary : undefined,
            strategicHighlights
          ).catch(() => { });
        }

        if (canSendEmails) {
          sendMeetingProcessedEmail(
            user.email,
            user.name || user.email.split('@')[0] || 'there',
            meeting.title || 'Meeting',
            aiAnalysis.summary,
            strategicHighlights,
            proUser ? 'pro' : 'free'
          ).catch(() => { });
        }

        console.log(`[RETRY] Successfully completed retry for meeting ${meeting._id}`);
      } catch (retryError: any) {
        console.error(`[RETRY] Retry failed for meeting ${meeting._id}:`, retryError.message);

        meeting.status = 'failed';
        meeting.processingError = String(retryError.message || retryError);
        meeting.processingCompletedAt = new Date();
        await meeting.save().catch(() => { });

        if (canSendPush && user.expoPushToken) {
          sendMeetingFailedNotification(
            user.expoPushToken,
            meeting.title || 'Meeting',
            retryError.message || 'Retry transcription failed'
          ).catch(() => { });
        }
        if (canSendEmails) {
          sendMeetingFailedEmail(
            user.email,
            user.name || user.email.split('@')[0] || 'there',
            meeting.title || 'Meeting',
            retryError.message || 'Retry transcription failed'
          ).catch(() => { });
        }
      }
    })();
  } catch (error: any) {
    logger.error({ error, clerkId, meetingId: id }, 'Error initiating meeting retry');
    sendError(res, 'RETRY_ERROR', 'Failed to initiate retry', 500);
  }
};
