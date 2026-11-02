// OWNER: PROMPT 2 — тесты проверки подписи Meta-вебхука (HMAC-SHA256, timing-safe).

import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { verifyMetaSignature } from '../verifySignature.js';

const SECRET = 'app-secret';
function sign(body: string): string {
  return `sha256=${createHmac('sha256', SECRET).update(body).digest('hex')}`;
}

describe('verifyMetaSignature', () => {
  it('валидная подпись над телом → true', () => {
    const body = '{"event":"x"}';
    expect(verifyMetaSignature(body, sign(body), SECRET)).toBe(true);
  });

  it('подделанное тело при той же подписи → false', () => {
    const body = '{"event":"x"}';
    expect(verifyMetaSignature('{"event":"tampered"}', sign(body), SECRET)).toBe(false);
  });

  it('нет заголовка подписи → false', () => {
    expect(verifyMetaSignature('x', undefined, SECRET)).toBe(false);
  });

  it('подпись другой длины → false (timingSafeEqual не бросает)', () => {
    expect(verifyMetaSignature('x', 'sha256=short', SECRET)).toBe(false);
  });
});
