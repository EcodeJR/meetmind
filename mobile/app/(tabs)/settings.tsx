import React, { useState, useCallback } from 'react';
import { Alert, StyleSheet, Text, TouchableOpacity, View, ScrollView, ActivityIndicator } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useAuth, useUser } from '@clerk/clerk-expo';
import { useRouter, useFocusEffect } from 'expo-router';
import apiClient from '@/services/api';
import { paymentService } from '@/services/paymentService';
import { theme } from '@/constants/theme';
import { Ionicons } from '@expo/vector-icons';
import * as ImagePicker from 'expo-image-picker';
import { Image } from 'react-native';
import * as FileSystem from 'expo-file-system/legacy';
import * as Sharing from 'expo-sharing';
import { getOfflineMeetingCount, processOfflineMeetingQueue } from '@/services/offlineMeetingQueue';

type UserData = {
  subscription: {
    plan: string;
    status: string;
    cancelAtPeriodEnd?: boolean;
  };
  meetingCount: number;
  storageUsedMB: number;
};

export default function SettingsScreen() {
  const { signOut, isSignedIn } = useAuth();
  const { user } = useUser();
  const router = useRouter();
  const [userData, setUserData] = useState<UserData | null>(null);
  const [queueCount, setQueueCount] = useState(0);
  const [workspaceInvitationCount, setWorkspaceInvitationCount] = useState(0);
  const [queueSyncing, setQueueSyncing] = useState(false);
  const [subscriptionSyncing, setSubscriptionSyncing] = useState(false);
  const [loading, setLoading] = useState(true);
  const userInitial = (user?.firstName?.charAt(0) || user?.primaryEmailAddress?.emailAddress?.charAt(0) || '?').toUpperCase();

  const fetchUserData = useCallback(async () => {
    try {
      const count = await getOfflineMeetingCount();
      setQueueCount(count);

      if (!isSignedIn) {
        setUserData(null);
        setWorkspaceInvitationCount(0);
        return;
      }

      const [response, invitationsResponse] = await Promise.all([
        apiClient.get('/users/me'),
        apiClient.get('/workspaces/invitations/pending'),
      ]);
      setUserData(response.data.data?.user || response.data.user || null);
      setWorkspaceInvitationCount((invitationsResponse.data?.data?.invitations || []).length);
    } catch (error) {
      console.error('Error fetching user data:', error);
    } finally {
      setLoading(false);
    }
  }, [isSignedIn]);

  useFocusEffect(
    useCallback(() => {
      fetchUserData();
    }, [fetchUserData])
  );

  const handleSignOut = async () => {
    await signOut();
    router.replace('/(auth)/sign-in');
  };

  const handleExportAccountData = async () => {
    try {
      setLoading(true);
      const response = await apiClient.get('/users/me/export');
      const exportData = response.data.data || response.data;
      const fileName = `memovoice-data-export-${new Date().toISOString().slice(0, 10)}.json`;
      const uri = `${FileSystem.documentDirectory}${fileName}`;
      await FileSystem.writeAsStringAsync(uri, JSON.stringify(exportData, null, 2), {
        encoding: FileSystem.EncodingType.UTF8,
      });

      if (await Sharing.isAvailableAsync()) {
        await Sharing.shareAsync(uri, { mimeType: 'application/json', dialogTitle: 'Save your Memovoice data export' });
      } else {
        Alert.alert('Export ready', `Your account data was saved to ${uri}`);
      }
    } catch (error) {
      console.error('Account data export failed:', error);
      Alert.alert('Export failed', 'We could not prepare your account data. Please try again.');
    } finally {
      setLoading(false);
    }
  };

  const handleUpdateAvatar = async () => {
    try {
      const result = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ['images'],
        allowsEditing: true,
        aspect: [1, 1],
        quality: 0.5,
        base64: true,
      });

      if (!result.canceled && result.assets[0].base64) {
        setLoading(true);
        const base64 = `data:image/jpeg;base64,${result.assets[0].base64}`;
        await user?.setProfileImage({
          file: base64,
        });
        Alert.alert('Success', 'Profile photo updated.');
      }
    } catch (error) {
      console.error('Error updating avatar:', error);
      Alert.alert('Error', 'Failed to update profile photo.');
    } finally {
      setLoading(false);
    }
  };

  const handleDeleteAccount = () => {
    Alert.alert(
      'Delete account?',
      'This permanently deletes your account, meetings, recordings, and saved data. This cannot be undone.',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Delete account',
          style: 'destructive',
          onPress: async () => {
            try {
              setLoading(true);
              console.log('[DELETE] Sending delete request to /users/me');
              const response = await apiClient.delete('/users/me');
              console.log('[DELETE] Response:', response.data);
              console.log('[DELETE] Signing out...');
              await signOut();
              router.replace('/(auth)/sign-in');
              console.log('[DELETE] Sign out complete');
            } catch (error: any) {
              console.error('[DELETE] Error:', error);
              console.error('[DELETE] Error message:', error?.message);
              console.error('[DELETE] Error code:', error?.code);
              console.error('[DELETE] Response status:', error?.response?.status);
              console.error('[DELETE] Response data:', error?.response?.data);
              const errorMsg = error?.response?.data?.error?.message || error?.message || 'Unknown error';
              Alert.alert('Could not delete account', errorMsg);
            } finally {
              setLoading(false);
            }
          }
        }
      ]
    );
  };

  const handleUploadQueuedNow = async () => {
    try {
      setQueueSyncing(true);
      const result = await processOfflineMeetingQueue();
      Alert.alert('Upload complete', `${result.processedCount} recording${result.processedCount === 1 ? '' : 's'} uploaded.`);
      await fetchUserData();
    } catch (error: any) {
      console.error('[SETTINGS] Manual queued upload failed:', error);
      Alert.alert('Upload failed', error?.message || 'Could not upload queued recordings right now.');
    } finally {
      setQueueSyncing(false);
    }
  };

  const handleCancelSubscription = () => {
    Alert.alert(
      'Cancel Subscription',
      'Are you sure you want to cancel your Pro plan? You will retain access until the end of your billing period.',
      [
        { text: 'Keep Plan', style: 'cancel' },
        {
          text: 'Yes, Cancel',
          style: 'destructive',
          onPress: async () => {
            try {
              setSubscriptionSyncing(true);
              await paymentService.cancelSubscription();
              Alert.alert('Cancelled', 'Your subscription has been cancelled and will not auto-renew.');
              await fetchUserData();
            } catch (error: any) {
              Alert.alert('Error', error.response?.data?.message || 'Failed to cancel subscription.');
            } finally {
              setSubscriptionSyncing(false);
            }
          },
        },
      ]
    );
  };

  return (
    <SafeAreaView style={styles.container}>
      <ScrollView showsVerticalScrollIndicator={false}>
        <View style={styles.header}>
          <Text style={styles.title}>Settings</Text>
          <Text style={styles.subtitle}>Manage your account and app preferences.</Text>
        </View>

        <View style={styles.section}>
          <Text style={styles.sectionLabel}>ACCOUNT</Text>
          <View style={styles.card}>
            <View style={styles.userRow}>
              {isSignedIn ? (
                <TouchableOpacity onPress={handleUpdateAvatar} style={styles.avatarContainer}>
                  {user?.imageUrl ? (
                    <Image source={{ uri: user.imageUrl }} style={styles.avatar} />
                  ) : (
                    <View style={styles.avatarPlaceholder}>
                      <Text style={styles.avatarText}>
                        {userInitial}
                      </Text>
                    </View>
                  )}
                  <View style={styles.editBadge}>
                    <Ionicons name="camera" size={12} color={theme.colors.onPrimary} />
                  </View>
                </TouchableOpacity>
              ) : (
                <View style={styles.authButtonsWrap}>
                  <TouchableOpacity style={styles.authSmallButton} onPress={() => router.push('/(auth)/sign-in')}>
                    <Text style={styles.authSmallButtonText}>Sign in</Text>
                  </TouchableOpacity>
                  <TouchableOpacity style={[styles.authSmallButton, styles.authSmallSecondary]} onPress={() => router.push('/(auth)/sign-up')}>
                    <Text style={[styles.authSmallButtonText, styles.authSmallSecondaryText]}>Sign up</Text>
                  </TouchableOpacity>
                </View>
              )}
              <View style={styles.userInfo}>
                <Text style={styles.userName}>{user?.fullName || 'Unauthenticated User'}</Text>
                <Text style={styles.userEmail}>{user?.primaryEmailAddress?.emailAddress || 'your_email@example.com'}</Text>

                {user ? (
                  <View style={styles.badgesRow}>
                    {loading ? (
                      <ActivityIndicator size="small" color={theme.colors.primary} />
                    ) : (
                      <>
                        <View style={[styles.planBadge, userData?.subscription?.plan === 'free' && styles.freeBadge]}>
                        <Text style={styles.planBadgeText}>{(userData?.subscription?.plan || 'free').toUpperCase()}</Text>
                      </View>
                      {userData?.subscription?.plan === 'free' && (
                        <TouchableOpacity
                          style={styles.upgradeButton}
                          onPress={() => router.push('/settings/upgrade')}
                        >
                          <Text style={styles.upgradeButtonText}>Upgrade</Text>
                        </TouchableOpacity>
                      )}
                    </>
                  )}
                </View> 
                ) : null}
                

                <TouchableOpacity onPress={handleUpdateAvatar} style={styles.changePhotoBtn}>
                  {user ? <Text style={styles.changePhotoText}>Change photo</Text> : null}
                  
                </TouchableOpacity>
              </View>
            </View>

            <View style={styles.statsRow}>
              <View style={styles.stat}>
                <Text style={styles.statValue}>{loading ? '...' : userData?.meetingCount || 0}</Text>
                <Text style={styles.statLabel}>Reports</Text>
              </View>
              <View style={styles.statDivider} />
              <View style={styles.stat}>
                <Text style={styles.statValue}>{loading ? '...' : (userData?.storageUsedMB || 0).toFixed(1)}MB</Text>
                <Text style={styles.statLabel}>Storage</Text>
              </View>
            </View>

            {isSignedIn && queueCount > 0 && (
              <View style={styles.queueCardRow}>
                <Text style={styles.queueCardText}>
                  {queueCount} local recording{queueCount === 1 ? '' : 's'} waiting to be attached
                </Text>
                <TouchableOpacity
                  style={styles.queueCardButton}
                  onPress={handleUploadQueuedNow}
                  disabled={queueSyncing}
                >
                  <Text style={styles.queueCardButtonText}>{queueSyncing ? 'Uploading...' : 'Upload now'}</Text>
                </TouchableOpacity>
              </View>
            )}
          </View>
        </View>

        {isSignedIn && workspaceInvitationCount > 0 && (
          <View style={styles.workspaceInviteBanner}>
            <View style={styles.workspaceInviteCopy}>
              <Ionicons name="people-outline" size={20} color={theme.colors.secondary} />
              <View style={{ flex: 1 }}>
                <Text style={styles.workspaceInviteTitle}>Workspace invitation{workspaceInvitationCount === 1 ? '' : 's'} waiting</Text>
                <Text style={styles.workspaceInviteText}>Review and accept your invitation in Workspaces.</Text>
              </View>
            </View>
            <TouchableOpacity onPress={() => router.push('/settings/workspaces')} accessibilityRole="button" accessibilityLabel="Review workspace invitations">
              <Text style={styles.workspaceInviteButton}>Review</Text>
            </TouchableOpacity>
          </View>
        )}

        <View style={styles.section}>
          <Text style={styles.sectionLabel}>PREFERENCES</Text>
          <View style={styles.menuCard}>
            <TouchableOpacity
              style={styles.menuItem}
              onPress={() => router.push('/settings/notifications')}
            >
              <View style={styles.menuIconContainer}>
                <Ionicons name="mail-outline" size={20} color={theme.colors.onSurface} />
              </View>
              <Text style={styles.menuItemText}>Notifications</Text>
              <Ionicons name="chevron-forward" size={16} color={theme.colors.outline} />
            </TouchableOpacity>

            <View style={styles.menuSeparator} />

            <TouchableOpacity
              style={styles.menuItem}
              onPress={() => router.push('/settings/integrations')}
            >
              <View style={styles.menuIconContainer}>
                <Ionicons name="calendar-outline" size={20} color={theme.colors.onSurface} />
              </View>
              <Text style={styles.menuItemText}>Calendar</Text>
              <Ionicons name="chevron-forward" size={16} color={theme.colors.outline} />
            </TouchableOpacity>

            <View style={styles.menuSeparator} />

            <TouchableOpacity
              style={styles.menuItem}
              onPress={() => router.push('/settings/workspaces')}
            >
              <View style={styles.menuIconContainer}>
                <Ionicons name="people-outline" size={20} color={theme.colors.onSurface} />
              </View>
              <Text style={styles.menuItemText}>Workspaces</Text>
              <Ionicons name="chevron-forward" size={16} color={theme.colors.outline} />
            </TouchableOpacity>

            <View style={styles.menuSeparator} />

            <TouchableOpacity
              style={styles.menuItem}
              onPress={() => router.push('/settings/alerts')}
            >
              <View style={styles.menuIconContainer}>
                <Ionicons name="flash-outline" size={20} color={theme.colors.onSurface} />
              </View>
              <Text style={styles.menuItemText}>Meeting alerts</Text>
              <Ionicons name="chevron-forward" size={16} color={theme.colors.outline} />
            </TouchableOpacity>

            <View style={styles.menuSeparator} />

            <TouchableOpacity
              style={styles.menuItem}
              onPress={() => router.push('/settings/linguistics')}
            >
              <View style={styles.menuIconContainer}>
                <Ionicons name="globe-outline" size={20} color={theme.colors.onSurface} />
              </View>
              <Text style={styles.menuItemText}>Language</Text>
              <Ionicons name="chevron-forward" size={16} color={theme.colors.outline} />
            </TouchableOpacity>

            <View style={styles.menuSeparator} />

            <TouchableOpacity
              style={styles.menuItem}
              onPress={() => router.push('/settings/storage')}
            >
              <View style={styles.menuIconContainer}>
                <Ionicons name="cloud-outline" size={20} color={theme.colors.onSurface} />
              </View>
              <Text style={styles.menuItemText}>Storage and privacy</Text>
              <Ionicons name="chevron-forward" size={16} color={theme.colors.outline} />
            </TouchableOpacity>
          </View>
        </View>

        {userData?.subscription?.plan === 'pro' && (
          <View style={styles.section}>
            <Text style={styles.sectionLabel}>SUBSCRIPTION</Text>
            <View style={styles.subscriptionCard}>
              <View style={styles.subscriptionCopy}>
                <Text style={styles.subscriptionTitle}>Pro plan</Text>
                <Text style={styles.subscriptionText}>
                  Cancel any time. Pro access remains active until the end of the billing cycle.
                </Text>
              </View>
              <TouchableOpacity
                style={[
                  styles.cancelSubscriptionButton,
                  (subscriptionSyncing || userData?.subscription?.cancelAtPeriodEnd) && { opacity: 0.6 },
                ]}
                onPress={handleCancelSubscription}
                disabled={subscriptionSyncing || Boolean(userData?.subscription?.cancelAtPeriodEnd)}
              >
                {subscriptionSyncing ? (
                  <ActivityIndicator size="small" color={theme.colors.error} />
                ) : (
                  <Text style={styles.cancelSubscriptionButtonText}>
                    {userData?.subscription?.cancelAtPeriodEnd ? 'Cancels at period end' : 'Cancel subscription'}
                  </Text>
                )}
              </TouchableOpacity>
            </View>
          </View>
        )}

        {isSignedIn && (
          <View style={styles.footerButtons}>
            <TouchableOpacity
              style={styles.signOutButton}
              onPress={() => router.push('/settings/contact-us')}
            >
              <Text style={styles.signOutText}>Contact Us</Text>
            </TouchableOpacity>

            <TouchableOpacity
              style={styles.signOutButton}
              onPress={handleExportAccountData}
            >
              <Text style={styles.signOutText}>Export My Data</Text>
            </TouchableOpacity>

            <View style={styles.accountActions}>
              <Text style={styles.sectionLabel}>ACCOUNT ACTIONS</Text>
              <Text style={styles.accountActionHint}>Sign out on this device, or permanently delete your account.</Text>
              <TouchableOpacity
                style={styles.signOutButton}
                onPress={() => {
                  Alert.alert('Sign out?', 'You can sign in again at any time.', [
                    { text: 'Cancel', style: 'cancel' },
                    { text: 'Sign out', onPress: handleSignOut },
                  ]);
                }}
              >
                <Text style={styles.signOutText}>Sign out</Text>
              </TouchableOpacity>

              <TouchableOpacity style={styles.deleteAccountButton} onPress={handleDeleteAccount}>
                <Text style={styles.deleteAccountText}>Delete account</Text>
              </TouchableOpacity>
            </View>
          </View>
        )}

        <View style={styles.footer}>
          <Text style={styles.footerText}>Memovoice v1.0.0 — Established 2026</Text>
        </View>
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: theme.colors.background,
  },
  header: {
    paddingHorizontal: theme.spacing.lg,
    paddingTop: theme.spacing.xl,
    paddingBottom: theme.spacing.xl,
  },
  title: {
    fontFamily: 'Manrope-Bold',
    fontSize: 32,
    color: theme.colors.primary,
    letterSpacing: -0.5,
  },
  subtitle: {
    fontFamily: 'Inter-Regular',
    fontSize: 14,
    color: theme.colors.onSurfaceVariant,
    marginTop: theme.spacing.xs,
  },
  section: {
    paddingHorizontal: theme.spacing.lg,
    marginBottom: theme.spacing.xl,
  },
  sectionLabel: {
    fontFamily: 'SpaceGrotesk-SemiBold',
    fontSize: 10,
    color: theme.colors.outline,
    letterSpacing: 2,
    marginBottom: theme.spacing.md,
  },
  card: {
    backgroundColor: theme.colors.surfaceContainerLowest,
    borderRadius: theme.borderRadius.md,
    padding: theme.spacing.lg,
    borderWidth: 1,
    borderColor: theme.colors.outlineVariant,
  },
  menuCard: {
    backgroundColor: theme.colors.surfaceContainerLowest,
    borderRadius: theme.borderRadius.md,
    borderWidth: 1,
    borderColor: theme.colors.outlineVariant,
    overflow: 'hidden',
  },
  subscriptionCard: {
    backgroundColor: theme.colors.surfaceContainerLowest,
    borderRadius: theme.borderRadius.md,
    borderWidth: 1,
    borderColor: theme.colors.outlineVariant,
    padding: theme.spacing.lg,
    gap: theme.spacing.md,
  },
  subscriptionCopy: {
    gap: 4,
  },
  subscriptionTitle: {
    fontFamily: 'Manrope-Bold',
    fontSize: 16,
    color: theme.colors.primary,
  },
  subscriptionText: {
    fontFamily: 'Inter-Regular',
    fontSize: 13,
    lineHeight: 20,
    color: theme.colors.onSurfaceVariant,
  },
  cancelSubscriptionButton: {
    alignSelf: 'flex-start',
    paddingHorizontal: theme.spacing.md,
    paddingVertical: theme.spacing.sm,
    borderRadius: 999,
    borderWidth: 1,
    borderColor: theme.colors.error,
    backgroundColor: 'rgba(211, 47, 47, 0.06)',
  },
  cancelSubscriptionButtonText: {
    fontFamily: 'Manrope-SemiBold',
    fontSize: 13,
    color: theme.colors.error,
  },
  userRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.spacing.lg,
  },
  avatarContainer: {
    position: 'relative',
  },
  avatar: {
    width: 80,
    height: 80,
    borderRadius: 40,
    backgroundColor: theme.colors.surfaceContainer,
  },
  avatarPlaceholder: {
    width: 80,
    height: 80,
    borderRadius: 40,
    backgroundColor: theme.colors.primary,
    justifyContent: 'center',
    alignItems: 'center',
  },
  avatarText: {
    color: theme.colors.onPrimary,
    fontFamily: 'SpaceGrotesk-SemiBold',
    fontSize: 32,
  },
  editBadge: {
    position: 'absolute',
    bottom: 0,
    right: 0,
    backgroundColor: theme.colors.primary,
    width: 24,
    height: 24,
    borderRadius: 12,
    justifyContent: 'center',
    alignItems: 'center',
    borderWidth: 2,
    borderColor: theme.colors.surfaceContainerLowest,
  },
  authButtonsWrap: {
    flexDirection: 'column',
    gap: theme.spacing.sm,
  },
  authSmallButton: {
    backgroundColor: theme.colors.primary,
    paddingHorizontal: theme.spacing.md,
    paddingVertical: theme.spacing.sm,
    borderRadius: theme.borderRadius.sm,
  },
  authSmallButtonText: {
    color: theme.colors.onPrimary,
    fontFamily: 'SpaceGrotesk-SemiBold',
  },
  authSmallSecondary: {
    backgroundColor: theme.colors.surfaceContainerLowest,
    borderWidth: 1,
    borderColor: theme.colors.outlineVariant,
  },
  authSmallSecondaryText: {
    color: theme.colors.onSurface,
  },
  userInfo: {
    flex: 1,
    gap: 2,
  },
  userName: {
    fontFamily: 'Manrope-Bold',
    fontSize: 20,
    color: theme.colors.primary,
  },
  userEmail: {
    fontFamily: 'Inter-Regular',
    fontSize: 14,
    color: theme.colors.onSurfaceVariant,
    marginBottom: 4,
  },
  badgesRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.spacing.xs,
    marginBottom: 6,
  },
  planBadge: {
    backgroundColor: theme.colors.accent,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 4,
  },
  freeBadge: {
    backgroundColor: theme.colors.outlineVariant,
  },
  planBadgeText: {
    fontFamily: 'SpaceGrotesk-SemiBold',
    fontSize: 10,
    color: theme.colors.onSecondary,
  },
  upgradeButton: {
    backgroundColor: theme.colors.primary,
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 6,
  },
  upgradeButtonText: {
    fontFamily: 'SpaceGrotesk-SemiBold',
    fontSize: 10,
    color: theme.colors.onPrimary,
  },
  changePhotoBtn: {
    marginTop: 2,
  },
  changePhotoText: {
    fontFamily: 'Inter-Medium',
    fontSize: 12,
    color: theme.colors.primary,
  },
  statsRow: {
    flexDirection: 'row',
    marginTop: theme.spacing.lg,
    paddingTop: theme.spacing.lg,
    borderTopWidth: 1,
    borderTopColor: theme.colors.surfaceContainer,
    justifyContent: 'space-around',
  },
  stat: {
    alignItems: 'center',
  },
  statValue: {
    fontFamily: 'SpaceGrotesk-SemiBold',
    fontSize: 20,
    color: theme.colors.primary,
  },
  statLabel: {
    fontFamily: 'Inter-Regular',
    fontSize: 12,
    color: theme.colors.onSurfaceVariant,
  },
  statDivider: {
    width: 1,
    backgroundColor: theme.colors.surfaceContainer,
  },
  queueCardRow: {
    marginTop: theme.spacing.md,
    paddingTop: theme.spacing.md,
    borderTopWidth: 1,
    borderTopColor: theme.colors.surfaceContainer,
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: theme.spacing.sm,
  },
  queueCardText: {
    flex: 1,
    color: theme.colors.onSurfaceVariant,
    fontFamily: 'Inter-Regular',
    fontSize: 13,
  },
  queueCardButton: {
    backgroundColor: theme.colors.primary,
    borderRadius: theme.borderRadius.base,
    paddingHorizontal: theme.spacing.md,
    paddingVertical: theme.spacing.sm,
  },
  queueCardButtonText: {
    color: theme.colors.onPrimary,
    fontFamily: 'SpaceGrotesk-SemiBold',
    fontSize: 12,
  },
  workspaceInviteBanner: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: theme.spacing.sm, marginHorizontal: theme.spacing.lg, marginBottom: theme.spacing.xl, padding: theme.spacing.md, borderRadius: theme.borderRadius.md, backgroundColor: theme.colors.surfaceContainerLowest, borderWidth: 1, borderColor: theme.colors.secondary },
  workspaceInviteCopy: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: theme.spacing.sm },
  workspaceInviteTitle: { fontFamily: 'Manrope-SemiBold', fontSize: 14, color: theme.colors.primary },
  workspaceInviteText: { fontFamily: 'Inter-Regular', fontSize: 12, color: theme.colors.onSurfaceVariant, marginTop: 2 },
  workspaceInviteButton: { fontFamily: 'Manrope-SemiBold', fontSize: 13, color: theme.colors.secondary },
  menuItem: {
    flexDirection: 'row',
    alignItems: 'center',
    padding: theme.spacing.md,
    gap: theme.spacing.md,
  },
  menuIconContainer: {
    width: 32,
    height: 32,
    borderRadius: 8,
    backgroundColor: theme.colors.surfaceContainer,
    justifyContent: 'center',
    alignItems: 'center',
  },
  menuItemText: {
    flex: 1,
    fontFamily: 'Inter-Regular',
    fontSize: 16,
    color: theme.colors.onSurface,
  },
  menuSeparator: {
    height: 1,
    backgroundColor: theme.colors.surfaceContainer,
    marginHorizontal: theme.spacing.md,
  },
  footerButtons: {
    paddingHorizontal: theme.spacing.lg,
    gap: theme.spacing.sm,
    marginTop: theme.spacing.md,
  },
  accountActions: {
    marginTop: theme.spacing.xl,
    paddingTop: theme.spacing.lg,
    borderTopWidth: 1,
    borderTopColor: theme.colors.outlineVariant,
  },
  accountActionHint: {
    fontFamily: 'Inter-Regular',
    fontSize: 13,
    lineHeight: 19,
    color: theme.colors.onSurfaceVariant,
    marginTop: -theme.spacing.xs,
    marginBottom: theme.spacing.md,
  },
  signOutButton: {
    backgroundColor: theme.colors.surfaceContainerLowest,
    borderRadius: theme.borderRadius.base,
    paddingVertical: theme.spacing.md,
    alignItems: 'center',
    borderWidth: 1,
    borderColor: theme.colors.outlineVariant,
  },
  signOutText: {
    fontFamily: 'Manrope-SemiBold',
    color: theme.colors.onSurface,
    fontSize: 16,
  },
  deleteAccountButton: {
    marginTop: theme.spacing.sm,
    paddingVertical: theme.spacing.md,
    alignItems: 'center',
  },
  deleteAccountText: {
    fontFamily: 'Manrope-SemiBold',
    color: theme.colors.error,
    fontSize: 13,
    textDecorationLine: 'underline',
  },
  footer: {
    alignItems: 'center',
    marginTop: theme.spacing.xl,
    paddingBottom: theme.spacing.xl,
  },
  footerHint: {
    fontFamily: 'SpaceGrotesk-Regular',
    fontSize: 10,
    color: theme.colors.outline,
    letterSpacing: 0.5,
  },
  footerText: {
    fontFamily: 'SpaceGrotesk-Regular',
    fontSize: 10,
    color: theme.colors.outline,
    letterSpacing: 0.5,
  },
});
