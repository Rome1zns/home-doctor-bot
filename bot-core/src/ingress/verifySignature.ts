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

// Проверка подписи вебхука Inrō: HMAC-SHA256('''${timestamp}.${rawBody}''', секрет
// подписки как есть, включая префикс whsec_) в hex, заголовок X-Inro-Signature
// вида "sha256=<hex>". Формула подтверждена эмпирически (debug-лог сырого тела
// + сверка с реальной доставкой через Inrō redeliver), не теоретическая догадка.
export function verifyInroSignature(
  rawBody: string | Buffer,
  timestampHeader: string | undefined,
  signatureHeader: string | undefined,
  secret: string,
): boolean {
  if (!timestampHeader || !signatureHeader || !secret) return false;

  const provided = signatureHeader.replace(/^sha256=/, '');
  const expected = createHmac('sha256', secret)
    .update(`${timestampHeader}.`)
    .update(rawBody)
    .digest('hex');

  const providedBuf = Buffer.from(provided);
  const expectedBuf = Buffer.from(expected);
  if (providedBuf.length !== expectedBuf.length) return false;
  return timingSafeEqual(providedBuf, expectedBuf);
}
