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

// Проверка подписи вебхука Inrō. Секрет, выданный Inrō при создании подписки,
// имеет вид whsec_<base64> — это формат Svix (используется многими SaaS для
// подписи вебхуков: заголовки svix-id/svix-timestamp/svix-signature, HMAC-SHA256
// над `${id}.${timestamp}.${rawBody}`). Схема определена по формату секрета, а НЕ
// подтверждена эмпирически — тестовая доставка через Inrō API не дошла до сервера
// в песочнице. Поэтому на вызывающей стороне (admin/server.ts) это пока soft-check
// (логируем несовпадение, не блокируем) — ужесточить до hard-reject после первого
// подтверждённого живого вебхука.
export function verifyInroSignature(
  rawBody: string | Buffer,
  svixId: string | undefined,
  svixTimestamp: string | undefined,
  svixSignature: string | undefined,
  secret: string,
): boolean {
  if (!svixId || !svixTimestamp || !svixSignature || !secret) return false;

  const secretBytes = Buffer.from(secret.replace(/^whsec_/, ''), 'base64');
  const signedContent = `${svixId}.${svixTimestamp}.${rawBody}`;
  const expected = createHmac('sha256', secretBytes).update(signedContent).digest('base64');
  const expectedBuf = Buffer.from(expected);

  return svixSignature
    .split(' ')
    .map((part) => part.split(',')[1])
    .filter((sig): sig is string => Boolean(sig))
    .some((sig) => {
      const provided = Buffer.from(sig);
      return provided.length === expectedBuf.length && timingSafeEqual(provided, expectedBuf);
    });
}
