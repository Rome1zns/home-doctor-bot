// OWNER: PROMPT 2 (Каналы + Ingress + HTTP-сервер ядра).
//
// Проверка подписи Meta-вебхука X-Hub-Signature-256 через META_APP_SECRET (ARCHITECTURE §10):
// HMAC-SHA256 над СЫРЫМ телом запроса + timing-safe сравнение. Для Baileys неприменимо.

import { createHmac, timingSafeEqual } from 'node:crypto';
import type { VerifySignatureFn } from './types.js';

export const verifyMetaSignature: VerifySignatureFn = (rawBody, signatureHeader, appSecret) => {
  if (!signatureHeader || !appSecret) return false;

  const expected = `sha256=${createHmac('sha256', appSecret).update(rawBody).digest('hex')}`;
  const provided = Buffer.from(signatureHeader);
  const expectedBuf = Buffer.from(expected);

  // timingSafeEqual бросает при разной длине — сверяем длину заранее.
  if (provided.length !== expectedBuf.length) return false;
  return timingSafeEqual(provided, expectedBuf);
};
