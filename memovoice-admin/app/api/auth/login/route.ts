import { NextRequest, NextResponse } from 'next/server';
import { verifyAdminCredentials, generateAdminToken, isAdminAuthConfigured } from '@/lib/auth';

const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const MAX_LOGIN_ATTEMPTS = 10;
const loginAttempts = new Map<string, { count: number; startedAt: number }>();

const getClientKey = (request: NextRequest): string =>
  request.headers.get('x-vercel-forwarded-for')
  || request.headers.get('x-forwarded-for')?.split(',')[0]?.trim()
  || 'unknown';

const isLoginRateLimited = (request: NextRequest): boolean => {
  const key = getClientKey(request);
  const now = Date.now();
  const entry = loginAttempts.get(key);
  if (!entry || now - entry.startedAt >= LOGIN_WINDOW_MS) {
    loginAttempts.set(key, { count: 1, startedAt: now });
    return false;
  }
  entry.count += 1;
  loginAttempts.set(key, entry);
  return entry.count > MAX_LOGIN_ATTEMPTS;
};

export async function POST(req: NextRequest) {
  if (isLoginRateLimited(req)) {
    return NextResponse.json({ error: 'Too many login attempts. Please try again later.' }, { status: 429 });
  }

  let credentials: { email?: unknown; password?: unknown };
  try {
    credentials = await req.json();
  } catch {
    return NextResponse.json({ error: 'Invalid request payload' }, { status: 400 });
  }

  const { email, password } = credentials;

  if (typeof email !== 'string' || typeof password !== 'string' || !email || !password || email.length > 254 || password.length > 1024) {
    return NextResponse.json({ error: 'Email and password are required' }, { status: 400 });
  }

  if (!isAdminAuthConfigured()) {
    return NextResponse.json({ error: 'Admin authentication is unavailable' }, { status: 503 });
  }

  if (!verifyAdminCredentials(email, password)) {
    return NextResponse.json({ error: 'Invalid credentials' }, { status: 401 });
  }

  try {
    const token = generateAdminToken(email);

    const response = NextResponse.json({ success: true, message: 'Login successful' });
    
    // Keep the browser session short-lived and inaccessible to client JavaScript.
    response.cookies.set('admin_token', token, {
      httpOnly: true,
      path: '/',
      maxAge: 60 * 60 * 8,
      sameSite: 'strict',
      secure: process.env.NODE_ENV === 'production',
    });

    return response;
  } catch {
    return NextResponse.json({ error: 'Admin authentication is unavailable' }, { status: 503 });
  }
}
