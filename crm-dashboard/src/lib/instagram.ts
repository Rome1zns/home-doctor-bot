// Instagram Messaging API (Meta, «Instagram API with Instagram Login»): проверка подписи
// вебхука, разбор входящих событий и отправка текста через Graph API (graph.instagram.com).
// Секреты читаются только на сервере (lib/env), в браузер/бандл не попадают.

import { createHmac, timingSafeEqual } from 'node:crypto';
import { igAccessToken, igAccountId } from './env';

// Версия Graph API — обычная константа версии REST (не секрет).
const GRAPH_BASE = 'https://graph.instagram.com/v21.0';
const SEND_TIMEOUT_MS = 20_000;
const SEND_MAX_ATTEMPTS = 3;

/** HMAC-SHA256 над СЫРЫМ телом запроса (X-Hub-Signature-256), timing-safe сравнение. */
export function verifyMetaSignature(
  rawBody: string,
  signatureHeader: string | null,
  appSecret: string,
): boolean {
  if (!signatureHeader || !appSecret) return false;
  const expected = `sha256=${createHmac('sha256', appSecret).update(rawBody).digest('hex')}`;
  const provided = Buffer.from(signatureHeader);
  const expectedBuf = Buffer.from(expected);
  if (provided.length !== expectedBuf.length) return false;
  return timingSafeEqual(provided, expectedBuf);
}

export type InstagramEventType = 'text' | 'postback' | 'reaction' | 'seen' | 'other';

export interface InstagramInbound {
  /** Instagram-scoped ID отправителя (IGSID) — получатель ответа. */
  igsid: string;
  /** ID нашего IG-аккаунта (recipient). */
  recipientId: string;
  /** ID сообщения Meta (для дедупа). */
  mid: string;
  /** Текст (для text/postback) либо null. */
  text: string | null;
  type: InstagramEventType;
  ts: number;
  raw: unknown;
}

interface RawMessagingEvent {
  sender?: { id?: string };
  recipient?: { id?: string };
  timestamp?: number;
  message?: { mid?: string; text?: string; is_echo?: boolean };
  postback?: { mid?: string; payload?: string; title?: string };
  reaction?: { mid?: string; reaction?: string };
  read?: unknown;
}

/** Разбор webhook-пейлоада Instagram (object='instagram', entry[].messaging[]). */
export function parseInstagramWebhook(payload: unknown): InstagramInbound[] {
  const out: InstagramInbound[] = [];
  const p = payload as { object?: string; entry?: Array<{ id?: string; messaging?: RawMessagingEvent[] }> } | null;
  if (!p || p.object !== 'instagram' || !Array.isArray(p.entry)) return out;

  for (const entry of p.entry) {
    const events = entry.messaging ?? [];
    for (const ev of events) {
      const igsid = ev.sender?.id ?? '';
      const recipientId = ev.recipient?.id ?? entry.id ?? '';
      const ts = ev.timestamp ?? 0;
      if (!igsid) continue;

      if (ev.message) {
        if (ev.message.is_echo) continue; // эхо наших же исходящих — игнор
        out.push({
          igsid,
          recipientId,
          mid: ev.message.mid ?? `msg-${igsid}-${ts}`,
          text: ev.message.text ?? null,
          type: 'text',
          ts,
          raw: ev,
        });
      } else if (ev.postback) {
        out.push({
          igsid,
          recipientId,
          mid: ev.postback.mid ?? `pb-${igsid}-${ts}`,
          text: ev.postback.payload ?? ev.postback.title ?? null,
          type: 'postback',
          ts,
          raw: ev,
        });
      } else if (ev.reaction) {
        out.push({ igsid, recipientId, mid: ev.reaction.mid ?? `rx-${igsid}-${ts}`, text: null, type: 'reaction', ts, raw: ev });
      } else if (ev.read) {
        out.push({ igsid, recipientId, mid: `seen-${igsid}-${ts}`, text: null, type: 'seen', ts, raw: ev });
      }
    }
  }
  return out;
}

async function fetchWithTimeout(url: string, init: RequestInit): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SEND_TIMEOUT_MS);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Отправить текст в Instagram Direct: POST graph.instagram.com/{ig-id}/messages.
 * Ретраи с бэк-оффом на сетевых сбоях / 429 / 5xx (повторная обработка ошибок Meta).
 * 4xx (кроме 429) — не ретраим (постоянная ошибка).
 */
export async function sendInstagramText(igsid: string, text: string): Promise<void> {
  const token = igAccessToken();
  if (!token) throw new Error('IG_ACCESS_TOKEN не задан');
  const url = `${GRAPH_BASE}/${igAccountId()}/messages`;
  const body = JSON.stringify({ recipient: { id: igsid }, message: { text } });

  let lastErr: unknown;
  for (let attempt = 1; attempt <= SEND_MAX_ATTEMPTS; attempt++) {
    try {
      const res = await fetchWithTimeout(url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body,
      });
      if (res.ok) return;
      const snippet = (await res.text()).slice(0, 300);
      if (res.status !== 429 && res.status < 500) {
        throw new Error(`Instagram send ${res.status}: ${snippet}`); // постоянная ошибка — без ретрая
      }
      lastErr = new Error(`Instagram send ${res.status}: ${snippet}`);
    } catch (error) {
      lastErr = error;
    }
    if (attempt < SEND_MAX_ATTEMPTS) {
      await new Promise((r) => setTimeout(r, 500 * attempt));
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error('Instagram send failed');
}
