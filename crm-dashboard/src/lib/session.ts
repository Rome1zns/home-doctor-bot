// Сессия дашборда: подписанный httpOnly-токен в cookie.
// Подпись — HMAC-SHA256 через Web Crypto (globalThis.crypto.subtle), чтобы модуль
// работал и в Edge-middleware, и в Node (route handlers / server actions).
// Секрет (CRM_SESSION_SECRET) читается из окружения и в браузер не попадает.

export const COOKIE_NAME = 'dd_crm_session';
const TTL_SECONDS = 8 * 60 * 60; // 8 часов

export interface SessionPayload {
  /** email вошедшего пользователя */
  sub: string;
  /** issued at (unix seconds) */
  iat: number;
  /** expires at (unix seconds) */
  exp: number;
}

function getSecret(): string | undefined {
  const s = process.env.CRM_SESSION_SECRET;
  return s && s.length > 0 ? s : undefined;
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  const base64 = btoa(binary);
  return base64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(input: string): Uint8Array {
  const base64 = input.replace(/-/g, '+').replace(/_/g, '/');
  const padded = base64 + '==='.slice((base64.length + 3) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

const encoder = new TextEncoder();

async function hmac(message: string, secret: string): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(message));
  return new Uint8Array(signature);
}

/** Постоянное по времени сравнение двух байтовых строк. */
function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

/** Создать подписанный токен сессии для email. Возвращает строку cookie-value. */
export async function createSession(email: string, nowMs: number): Promise<string | null> {
  const secret = getSecret();
  if (!secret) return null;
  const iat = Math.floor(nowMs / 1000);
  const payload: SessionPayload = { sub: email, iat, exp: iat + TTL_SECONDS };
  const body = toBase64Url(encoder.encode(JSON.stringify(payload)));
  const sig = toBase64Url(await hmac(body, secret));
  return `${body}.${sig}`;
}

/** Проверить токен. Возвращает payload при валидной подписи и не истёкшем сроке. */
export async function verifySession(token: string, nowMs: number): Promise<SessionPayload | null> {
  const secret = getSecret();
  if (!secret) return null;
  const dot = token.indexOf('.');
  if (dot <= 0) return null;
  const body = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  let expected: Uint8Array;
  try {
    expected = await hmac(body, secret);
  } catch {
    return null;
  }
  let provided: Uint8Array;
  try {
    provided = fromBase64Url(sig);
  } catch {
    return null;
  }
  if (!timingSafeEqual(expected, provided)) return null;

  let payload: SessionPayload;
  try {
    payload = JSON.parse(new TextDecoder().decode(fromBase64Url(body))) as SessionPayload;
  } catch {
    return null;
  }
  if (typeof payload.exp !== 'number' || payload.exp * 1000 < nowMs) return null;
  return payload;
}

/** Атрибуты cookie сессии (без значения). secure — только по HTTPS в проде. */
export function sessionCookieOptions(secure: boolean) {
  return {
    httpOnly: true,
    sameSite: 'lax' as const,
    secure,
    path: '/',
    maxAge: TTL_SECONDS,
  };
}
