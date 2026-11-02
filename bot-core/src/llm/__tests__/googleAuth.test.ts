// Тесты токен-провайдера сервисного аккаунта Google: разбор GOOGLE_SERVICE_ACCOUNT_JSON
// (JSON/base64), выпуск JWT (структура и клеймы), кэширование access_token, single-flight и
// обновление по истечении. Сеть замокана (fetchImpl), ключ — настоящий RSA, сгенерированный
// node:crypto (WebCrypto-подпись требует валидный PKCS8).

import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { generateKeyPairSync } from 'node:crypto';
import { createLogger } from '../../config/logger.js';
import { GoogleAuthError, createTokenProvider, parseServiceAccountJson } from '../googleAuth.js';

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PRIVATE_KEY_PEM = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

const KEY_JSON = JSON.stringify({
  type: 'service_account',
  client_email: 'bot@citric-shine-501200-m8.iam.gserviceaccount.com',
  private_key: PRIVATE_KEY_PEM,
  token_uri: 'https://oauth2.googleapis.com/token',
});

const logger = createLogger({ level: 'error', sink: () => {} });

function tokenResponse(token = 'test-access-token', expiresIn = 3600): Response {
  return new Response(JSON.stringify({ access_token: token, expires_in: expiresIn }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

function b64urlToJson(segment: string): Record<string, unknown> {
  const b64 = segment.replace(/-/g, '+').replace(/_/g, '/');
  return JSON.parse(Buffer.from(b64, 'base64').toString('utf8')) as Record<string, unknown>;
}

describe('parseServiceAccountJson', () => {
  it('принимает сырой JSON', () => {
    const key = parseServiceAccountJson(KEY_JSON);
    expect(key.client_email).toContain('@');
    expect(key.private_key).toContain('PRIVATE KEY');
  });

  it('принимает base64 от JSON (формат для .env)', () => {
    const key = parseServiceAccountJson(Buffer.from(KEY_JSON, 'utf8').toString('base64'));
    expect(key.client_email).toContain('@');
  });

  it('отклоняет мусор, пустую строку и JSON без обязательных полей', () => {
    expect(() => parseServiceAccountJson('')).toThrow(GoogleAuthError);
    expect(() => parseServiceAccountJson('не base64 и не json')).toThrow(GoogleAuthError);
    expect(() => parseServiceAccountJson('{"foo":1}')).toThrow(GoogleAuthError);
    expect(() => parseServiceAccountJson('{"client_email":"a@b.c"}')).toThrow(GoogleAuthError);
  });
});

describe('createTokenProvider', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-02T10:00:00Z'));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('выпускает JWT с корректными клеймами и возвращает access_token', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(tokenResponse());
    const provider = createTokenProvider({
      serviceAccountJson: KEY_JSON,
      logger,
      fetchImpl: fetchImpl,
    });

    const token = await provider.getToken();
    expect(token).toBe('test-access-token');
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    const [url, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://oauth2.googleapis.com/token');
    const body = init.body as URLSearchParams;
    expect(body.get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:jwt-bearer');

    const assertion = body.get('assertion')!;
    const [headerB64, claimsB64] = assertion.split('.');
    expect(b64urlToJson(headerB64!)).toEqual({ alg: 'RS256', typ: 'JWT' });
    const claims = b64urlToJson(claimsB64!);
    expect(claims['iss']).toBe('bot@citric-shine-501200-m8.iam.gserviceaccount.com');
    expect(claims['scope']).toBe('https://www.googleapis.com/auth/cloud-platform');
    expect(claims['aud']).toBe('https://oauth2.googleapis.com/token');
    expect((claims['exp'] as number) - (claims['iat'] as number)).toBe(3610);
  });

  it('кэширует токен и обновляет его после истечения', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(tokenResponse('token-1', 3600))
      .mockResolvedValueOnce(tokenResponse('token-2', 3600));
    const provider = createTokenProvider({
      serviceAccountJson: KEY_JSON,
      logger,
      fetchImpl: fetchImpl,
    });

    expect(await provider.getToken()).toBe('token-1');
    expect(await provider.getToken()).toBe('token-1'); // кэш — второго запроса нет
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    // Спустя 56 минут (> 3600с − 5 мин запаса) кэш протух → новый выпуск.
    vi.advanceTimersByTime(56 * 60_000);
    expect(await provider.getToken()).toBe('token-2');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('single-flight: параллельные getToken делают один запрос', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(tokenResponse());
    const provider = createTokenProvider({
      serviceAccountJson: KEY_JSON,
      logger,
      fetchImpl: fetchImpl,
    });

    const [a, b, c] = await Promise.all([
      provider.getToken(),
      provider.getToken(),
      provider.getToken(),
    ]);
    expect(a).toBe('test-access-token');
    expect(b).toBe('test-access-token');
    expect(c).toBe('test-access-token');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('ошибка token-эндпоинта → GoogleAuthError (без кэширования сбоя)', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(new Response('denied', { status: 403 }))
      .mockResolvedValueOnce(tokenResponse('token-after-retry'));
    const provider = createTokenProvider({
      serviceAccountJson: KEY_JSON,
      logger,
      fetchImpl: fetchImpl,
    });

    await expect(provider.getToken()).rejects.toThrow(GoogleAuthError);
    // Следующий вызов пробует заново (сбой не «залипает» в single-flight).
    expect(await provider.getToken()).toBe('token-after-retry');
  });
});
