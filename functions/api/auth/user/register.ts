import { PagesFunction } from '@cloudflare/workers-types';
import {
  hashUserPassword, signUserJwt, jsonResponse, generateId,
} from '../../../_lib/userAuth';

type Env = { DB: D1Database; USER_JWT_SECRET: string };

export const onRequestPost: PagesFunction<Env> = async (context) => {
  const { DB, USER_JWT_SECRET } = context.env;

  try {
    const body: any = await context.request.json();
    const name = String(body.name || '').trim();
    const email = String(body.email || '').trim().toLowerCase();

    // Accept phone from any of these keys (matches AuthScreen's `mobileNumber`).
    const rawPhone = String(
      body.phone ?? body.mobileNumber ?? body.mobile_number ?? ''
    ).trim();
    const phone = rawPhone ? normalizePhone(rawPhone) : null;

    const password = String(body.password || '');
    const username = body.username ? String(body.username).trim().toLowerCase() : null;
    const country = String(body.country || 'TZ').trim();

    if (!name || name.length < 2) {
      return jsonResponse({ error: 'Name is required (min 2 chars)' }, 400);
    }
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return jsonResponse({ error: 'Valid email is required' }, 400);
    }
    // Phone is optional, but if supplied it must look like a phone number.
    if (rawPhone && !phone) {
      return jsonResponse({ error: 'Invalid phone number' }, 400);
    }
    if (phone && phone.replace(/\D/g, '').length < 9) {
      return jsonResponse({ error: 'Phone number is too short' }, 400);
    }
    if (!password || password.length < 6) {
      return jsonResponse({ error: 'Password must be at least 6 characters' }, 400);
    }

    // ── Uniqueness checks ──
    const existingEmail = await DB.prepare('SELECT id FROM users WHERE email = ?')
      .bind(email)
      .first();
    if (existingEmail) {
      return jsonResponse({ error: 'Email already registered' }, 409);
    }

    if (username) {
      const existingUser = await DB.prepare('SELECT id FROM users WHERE username = ?')
        .bind(username)
        .first();
      if (existingUser) {
        return jsonResponse({ error: 'Username already taken' }, 409);
      }
    }

    if (phone) {
      // Phone uniqueness across the side table. Match tolerant forms.
      const candidates = buildPhoneCandidates(rawPhone);
      for (const candidate of candidates) {
        const existingPhone = await DB.prepare(
          'SELECT user_id FROM user_phones WHERE phone = ? LIMIT 1'
        ).bind(candidate).first();
        if (existingPhone) {
          return jsonResponse({ error: 'Phone number already registered' }, 409);
        }
      }
    }

    // ── Insert user (users table untouched) ──
    const id = generateId('user');
    const passwordHash = await hashUserPassword(password);
    const profileImage = body.profile_image_url
      || `https://ui-avatars.com/api/?name=${encodeURIComponent(name.slice(0, 1).toUpperCase())}&background=1877F2&color=fff&size=128&bold=true&rounded=true`;

    await DB.prepare(`
      INSERT INTO users (
        id, name, username, email, password_hash,
        profile_image_url, country, role, is_verified
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'user', 0)
    `).bind(id, name, username, email, passwordHash, profileImage, country).run();

    // ── Insert phone into side table (best-effort, after user exists) ──
    let phoneSaved: string | null = null;
    if (phone) {
      try {
        await DB.prepare(`
          INSERT INTO user_phones (user_id, phone, phone_verified)
          VALUES (?, ?, 0)
        `).bind(id, phone).run();
        phoneSaved = phone;
      } catch (e) {
        // Don't fail registration if side table missing — log and continue.
        console.error('Failed to save phone:', e);
      }
    }

    const token = await signUserJwt(
      { sub: id, email, role: 'user' },
      USER_JWT_SECRET
    );

    return jsonResponse({
      token,
      user: {
        id,
        name,
        username,
        email,
        phone: phoneSaved,               // ← new, additive
        profile_image_url: profileImage,
        bio: '',
        country,
        role: 'user',
        is_verified: 0,
      },
    }, 201);
  } catch (err) {
    console.error('User register error:', err);
    return jsonResponse({ error: 'Registration failed' }, 500);
  }
};

export const onRequestOptions: PagesFunction = async () =>
  new Response(null, {
    status: 204,
    headers: {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    },
  });

// ── Phone helpers (mirror login.ts) ───────────────────────────
function normalizePhone(input: string): string {
  const trimmed = input.trim();
  const hasPlus = trimmed.startsWith('+');
  const digits = trimmed.replace(/\D/g, '');
  if (!digits) return '';
  return (hasPlus ? '+' : '') + digits;
}

function buildPhoneCandidates(raw: string): string[] {
  const normalized = normalizePhone(raw);
  const digits = normalized.replace(/\D/g, '');
  const set = new Set<string>();
  if (normalized) set.add(normalized);
  if (digits) set.add(digits);
  if (digits.length >= 9) set.add(digits.slice(-9));
  if (digits.length >= 10) set.add(digits.slice(-10));
  return [...set];
}
