// OAuth2-токен сервисного аккаунта Google для Vertex AI БЕЗ SDK и без новых зависимостей:
// подписываем JWT (RS256) приватным ключом из GOOGLE_SERVICE_ACCOUNT_JSON и обмениваем его на
// access_token (grant urn:ietf:params:oauth:grant-type:jwt-bearer). Подпись — через WebCrypto
// (crypto.subtle): доступен и в Node 20+ (globalThis.crypto), и в Cloudflare Workers — один код
// на оба рантайма (VPS-WhatsApp и cf-worker-Instagram). Значения ключа/токена в логи НЕ пишем.

import type { Logger } from '../config/logger.js';

/** Ошибка авторизации Google (кривой ключ, отказ token-эндпоинта). */
export class GoogleAuthError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'GoogleAuthError';
  }
}

/** Минимально необходимые поля JSON-ключа сервисного аккаунта. */
export interface ServiceAccountKey {
  client_email: string;
  private_key: string;
  project_id?: string;
  token_uri?: string;
}

const DEFAULT_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const SCOPE = 'https://www.googleapis.com/auth/cloud-platform';
/** Срок жизни выписываемого JWT (сек) — максимум, разрешённый Google. */
const JWT_LIFETIME_S = 3600;
/** За сколько до истечения access_token считаем его протухшим (запас на длинный запрос). */
const REFRESH_MARGIN_MS = 5 * 60_000;
/** Таймаут запроса к token-эндпоинту (мс). */
const TOKEN_FETCH_TIMEOUT_MS = 10_000;

/**
 * Разобрать GOOGLE_SERVICE_ACCOUNT_JSON: сырой JSON (первый символ `{`) или base64 от него
 * (base64 удобен для .env — JSON ключа многострочный и ломает парсер dotenv).
 */
export function parseServiceAccountJson(raw: string): ServiceAccountKey {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new GoogleAuthError('GOOGLE_SERVICE_ACCOUNT_JSON пуст');
  }
  let jsonText = trimmed;
  if (!trimmed.startsWith('{')) {
    try {
      jsonText = atob(trimmed.replace(/\s+/g, ''));
    } catch (error) {
      throw new GoogleAuthError('GOOGLE_SERVICE_ACCOUNT_JSON: не JSON и не валидный base64', {
        cause: error,
      });
    }
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch (error) {
    throw new GoogleAuthError('GOOGLE_SERVICE_ACCOUNT_JSON: невалидный JSON', { cause: error });
  }
  const key = parsed as Partial<ServiceAccountKey>;
  if (typeof key.client_email !== 'string' || key.client_email.length === 0) {
    throw new GoogleAuthError('GOOGLE_SERVICE_ACCOUNT_JSON: нет client_email');
  }
  if (typeof key.private_key !== 'string' || !key.private_key.includes('PRIVATE KEY')) {
    throw new GoogleAuthError('GOOGLE_SERVICE_ACCOUNT_JSON: нет private_key (PEM PKCS8)');
  }
  return {
    client_email: key.client_email,
    private_key: key.private_key,
    project_id: typeof (parsed as any).project_id === 'string' ? (parsed as any).project_id : undefined,
    token_uri: typeof key.token_uri === 'string' ? key.token_uri : undefined,
  };
}

/** PEM PKCS8 («-----BEGIN PRIVATE KEY-----») → DER-байты для crypto.subtle.importKey. */
function pemToPkcs8(pem: string): Uint8Array {
  const body = pem
    .replace(/-----BEGIN PRIVATE KEY-----/, '')
    .replace(/-----END PRIVATE KEY-----/, '')
    .replace(/\s+/g, '');
  const binary = atob(body);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** base64url без паддинга (алфавит JWT) из байтов. */
function b64url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]!);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function b64urlJson(value: unknown): string {
  return b64url(new TextEncoder().encode(JSON.stringify(value)));
}

export interface TokenProvider {
  /** Действующий access_token (из кэша или свежевыпущенный). */
  getToken(): Promise<string>;
}

export interface TokenProviderDeps {
  /** Содержимое GOOGLE_SERVICE_ACCOUNT_JSON (сырой JSON или base64). */
  serviceAccountJson: string;
  logger: Logger;
  /** Подмена fetch для тестов. */
  fetchImpl?: typeof fetch;
}

/** Тип ключа WebCrypto, выведенный из importKey (имя CryptoKey не входит в lib tsconfig). */
type WebCryptoKey = Awaited<ReturnType<typeof crypto.subtle.importKey>>;

/**
 * Провайдер access_token сервисного аккаунта с кэшем (до exp − 5 мин) и single-flight
 * (параллельные getToken при протухшем кэше не выпускают несколько JWT).
 */
export function createTokenProvider(deps: TokenProviderDeps): TokenProvider {
  const log = deps.logger.child({ component: 'google-auth' });
  const doFetch = deps.fetchImpl ?? globalThis.fetch;

  let key: ServiceAccountKey | null = null;
  let cryptoKey: WebCryptoKey | null = null;
  let cachedToken: { value: string; expiresAt: number } | null = null;
  let inflight: Promise<string> | null = null;

  async function importKey(): Promise<WebCryptoKey> {
    if (cryptoKey) return cryptoKey;
    key ??= parseServiceAccountJson(deps.serviceAccountJson);
    try {
      cryptoKey = await crypto.subtle.importKey(
        'pkcs8',
        pemToPkcs8(key.private_key) as unknown as ArrayBuffer,
        { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
        false,
        ['sign'],
      );
    } catch (error) {
      throw new GoogleAuthError('не удалось импортировать private_key (ожидается RSA PKCS8)', {
        cause: error,
      });
    }
    return cryptoKey;
  }

  async function fetchToken(): Promise<string> {
    const signingKey = await importKey();
    const account = key!;
    const tokenUrl = account.token_uri ?? DEFAULT_TOKEN_URL;

    const nowS = Math.floor(Date.now() / 1000);
    const header = b64urlJson({ alg: 'RS256', typ: 'JWT' });
    // iat со сдвигом −10с — страховка от рассинхронизации часов с Google.
    const claims = b64urlJson({
      iss: account.client_email,
      scope: SCOPE,
      aud: tokenUrl,
      iat: nowS - 10,
      exp: nowS + JWT_LIFETIME_S,
    });
    const signingInput = `${header}.${claims}`;
    const signature = await crypto.subtle.sign(
      'RSASSA-PKCS1-v1_5',
      signingKey,
      new TextEncoder().encode(signingInput),
    );
    const jwt = `${signingInput}.${b64url(new Uint8Array(signature))}`;

    let response: Response;
    try {
      response = await doFetch(tokenUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
          assertion: jwt,
        }),
        signal: AbortSignal.timeout(TOKEN_FETCH_TIMEOUT_MS),
      });
    } catch (error) {
      throw new GoogleAuthError('token-эндпоинт Google недоступен (сеть/таймаут)', { cause: error });
    }
    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      throw new GoogleAuthError(`token-эндпоинт Google: HTTP ${response.status}`, {
        cause: detail.slice(0, 300),
      });
    }
    let body: { access_token?: string; expires_in?: number };
    try {
      body = (await response.json()) as { access_token?: string; expires_in?: number };
    } catch (error) {
      throw new GoogleAuthError('token-эндпоинт Google: невалидный JSON ответа', { cause: error });
    }
    if (typeof body.access_token !== 'string' || body.access_token.length === 0) {
      throw new GoogleAuthError('token-эндпоинт Google: пустой access_token');
    }
    const ttlMs = (typeof body.expires_in === 'number' ? body.expires_in : JWT_LIFETIME_S) * 1000;
    cachedToken = { value: body.access_token, expiresAt: Date.now() + ttlMs - REFRESH_MARGIN_MS };
    log.debug('access_token обновлён', { ttlS: Math.round(ttlMs / 1000) });
    return body.access_token;
  }

  return {
    async getToken(): Promise<string> {
      if (cachedToken && Date.now() < cachedToken.expiresAt) return cachedToken.value;
      // single-flight: параллельные вызовы ждут один и тот же выпуск токена.
      inflight ??= fetchToken().finally(() => {
        inflight = null;
      });
      return inflight;
    },
  };
}
