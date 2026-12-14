// UChatInstagramAdapter — канал Instagram Direct через UChat REST API + входящий вебхук POST /webhooks/uchat.
// Сохраняет связку user_ns (ID подписчика UChat) ↔ user_id (Instagram IGSID) и профиль клиента.

import { createHash } from 'node:crypto';
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import type { AppConfig } from '../config/env.js';
import type { Logger } from '../config/logger.js';
import type {
  ChannelAdapter,
  IncomingMessage,
  IncomingMessageHandler,
  MediaPayload,
} from '../domain/index.js';
import { createDedupStore } from '../ingress/dedup.js';
import {
  prepareInstagramVoiceUrl,
  registerInstagramVoiceRoute,
  splitInstagramText,
} from './igMediaHelper.js';
import { createUChatClient, type UChatClient } from './uchatClient.js';
import {
  setUChatInboundHandler,
  type UChatAttachmentPayload,
  type UChatInboundPayload,
} from './uchatWebhookBus.js';

export interface UChatSubscriberRecord {
  userNs: string;
  userId?: string;
  name?: string;
  username?: string;
  updatedAt: number;
}

export interface UChatAdapterDeps {
  config: AppConfig;
  logger: Logger;
  /** Опциональная инъекция клиента для unit-тестов. */
  client?: UChatClient;
  /** Опциональный путь кэша подписчиков (для тестов). */
  storePath?: string;
}

const MEDIA_DOWNLOAD_TIMEOUT_MS = 30_000;
const DEFAULT_STORE_PATH = path.resolve('data', '.uchat_subscribers.json');
const DEDUP_WINDOW_MS = 10_000;

function nonEmptyStr(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function isTruthyFlag(value: unknown): boolean {
  if (value === true || value === 1) return true;
  if (typeof value === 'string') return /^(1|true|yes|on)$/i.test(value.trim());
  return false;
}

function parseTimestamp(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value < 1e12 ? value * 1000 : value;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^\d+$/.test(trimmed)) {
      const n = Number(trimmed);
      return n < 1e12 ? n * 1000 : n;
    }
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed)) return parsed;
  }
  return Date.now();
}

function buildDisplayName(payload: UChatInboundPayload): string | undefined {
  const full = nonEmptyStr(payload.name);
  if (full) return full;
  const first = nonEmptyStr(payload.first_name);
  const last = nonEmptyStr(payload.last_name);
  const joined = [first, last].filter(Boolean).join(' ').trim();
  return joined.length > 0 ? joined : undefined;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return parsed as Record<string, unknown>;
        }
      } catch {
        return null;
      }
    }
  }
  return null;
}

function pickAttachment(payload: UChatInboundPayload): UChatAttachmentPayload | null {
  if (Array.isArray(payload.attachments) && payload.attachments.length > 0) {
    const first = payload.attachments[0];
    if (first && nonEmptyStr(first.url)) return first;
  }
  const url = nonEmptyStr(payload.attachment_url);
  if (url) {
    return { type: nonEmptyStr(payload.attachment_type) ?? 'image', url };
  }
  if (payload.message && typeof payload.message === 'object') {
    const msgUrl = nonEmptyStr(payload.message.url);
    if (msgUrl) {
      return { type: nonEmptyStr(payload.message.type) ?? 'image', url: msgUrl };
    }
  }
  // UChat {{last_message}} JSON (может приходить в message_id при настройке через Flow Builder)
  const lastMsg = asRecord(payload.message_id);
  if (lastMsg) {
    const directUrl = nonEmptyStr(lastMsg['url']) ?? nonEmptyStr(asRecord(lastMsg['payload'])?.['url']);
    if (directUrl) {
      return { type: nonEmptyStr(lastMsg['type']) ?? 'image', url: directUrl };
    }
    const nestedAtt = Array.isArray(lastMsg['attachments']) ? lastMsg['attachments'][0] : undefined;
    const nestedRec = asRecord(nestedAtt);
    const nestedUrl =
      nonEmptyStr(nestedRec?.['url']) ?? nonEmptyStr(asRecord(nestedRec?.['payload'])?.['url']);
    if (nestedUrl) {
      return { type: nonEmptyStr(nestedRec?.['type']) ?? 'image', url: nestedUrl };
    }
  }
  return null;
}

function extractInboundText(payload: UChatInboundPayload): string | undefined {
  const direct = nonEmptyStr(payload.last_input_text) ?? nonEmptyStr(payload.text);
  if (direct) return direct;
  if (typeof payload.message === 'string') return nonEmptyStr(payload.message);
  if (payload.message && typeof payload.message === 'object') {
    return nonEmptyStr(payload.message.text);
  }
  const lastMsg = asRecord(payload.message_id);
  if (lastMsg) {
    return nonEmptyStr(lastMsg['text']);
  }
  return undefined;
}

function resolveMessageId(
  payload: UChatInboundPayload,
  userNs: string,
  text: string | undefined,
  attachmentUrl: string | undefined,
  timestamp: number,
): string {
  const lastMsg = asRecord(payload.message_id);
  const rawId =
    (lastMsg
      ? nonEmptyStr(lastMsg['id']) ?? nonEmptyStr(lastMsg['mid']) ?? nonEmptyStr(lastMsg['message_id'])
      : nonEmptyStr(payload.message_id)) ?? nonEmptyStr(payload.last_message_id);
  if (rawId) return `uch_${rawId}`;
  const bucket = Math.floor(timestamp / DEDUP_WINDOW_MS);
  const hash = createHash('sha256')
    .update(`${userNs}|${bucket}|${text ?? ''}|${attachmentUrl ?? ''}`)
    .digest('hex')
    .slice(0, 20);
  return `uch_${hash}`;
}

export function createUChatInstagramAdapter(
  deps: UChatAdapterDeps,
): ChannelAdapter & {
  getContactInfo(jid: string): { phone?: string; name?: string; username?: string } | undefined;
} {
  const log = deps.logger.child({ channel: 'uchat-instagram' });
  const { enabled, uchat } = deps.config.instagram;
  const storePath = deps.storePath ?? DEFAULT_STORE_PATH;
  const client =
    deps.client ??
    (enabled && uchat.apiToken
      ? createUChatClient({ apiToken: uchat.apiToken, baseUrl: uchat.baseUrl, logger: log })
      : null);

  let handler: IncomingMessageHandler | null = null;
  const dedup = createDedupStore({ logger: log });
  const byUserNs = new Map<string, UChatSubscriberRecord>();
  const userNsByUserId = new Map<string, string>();
  let storeLoaded = false;

  registerInstagramVoiceRoute();

  async function loadStore(): Promise<void> {
    if (storeLoaded) return;
    storeLoaded = true;
    try {
      const raw = JSON.parse(await fsp.readFile(storePath, 'utf8')) as {
        subscribers?: UChatSubscriberRecord[];
      };
      for (const rec of raw.subscribers ?? []) {
        if (!rec?.userNs) continue;
        byUserNs.set(rec.userNs, rec);
        if (rec.userId) userNsByUserId.set(rec.userId, rec.userNs);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        log.warn('uchat: не удалось загрузить кэш подписчиков', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  async function saveStore(): Promise<void> {
    try {
      await fsp.mkdir(path.dirname(storePath), { recursive: true });
      const tmp = `${storePath}.tmp`;
      await fsp.writeFile(
        tmp,
        JSON.stringify({ subscribers: Array.from(byUserNs.values()) }),
      );
      await fsp.rename(tmp, storePath);
    } catch (error) {
      log.warn('uchat: не удалось сохранить кэш подписчиков', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  function rememberSubscriber(record: UChatSubscriberRecord): void {
    const prev = byUserNs.get(record.userNs);
    const merged: UChatSubscriberRecord = {
      userNs: record.userNs,
      userId: record.userId ?? prev?.userId,
      name: record.name ?? prev?.name,
      username: record.username ?? prev?.username,
      updatedAt: record.updatedAt,
    };
    byUserNs.set(record.userNs, merged);
    if (merged.userId) userNsByUserId.set(merged.userId, merged.userNs);
    void saveStore();
  }

  function normalize(payload: UChatInboundPayload, userNs: string): IncomingMessage | null {
    const timestamp = parseTimestamp(payload.timestamp);
    const attachment = pickAttachment(payload);
    const text = extractInboundText(payload);
    const id = resolveMessageId(payload, userNs, text, attachment?.url, timestamp);
    const base = {
      id,
      channel: 'instagram' as const,
      from: `ig:${userNs}`,
      timestamp,
      raw: payload,
    };

    if (attachment?.url) {
      const type = (nonEmptyStr(attachment.type) ?? '').toLowerCase();
      const mimeType = nonEmptyStr(attachment.mime_type) ?? nonEmptyStr(attachment.mimeType);
      if (type === 'audio' || type === 'voice') {
        return { ...base, kind: 'voice', attachment: { url: attachment.url, mimeType } };
      }
      if (type === 'sticker') {
        return { ...base, kind: 'sticker' };
      }
      if (type === 'video') {
        return {
          ...base,
          kind: 'image',
          text,
          attachment: { url: attachment.url, mimeType: mimeType ?? 'video/mp4' },
        };
      }
      return { ...base, kind: 'image', text, attachment: { url: attachment.url, mimeType } };
    }

    return text ? { ...base, kind: 'text', text } : null;
  }

  async function resolveUserNsFromPayload(payload: UChatInboundPayload): Promise<string | null> {
    const directNs = nonEmptyStr(payload.user_ns);
    if (directNs) return directNs;
    const userId = nonEmptyStr(payload.user_id);
    if (!userId) return null;
    await loadStore();
    const cached = userNsByUserId.get(userId);
    if (cached) return cached;
    if (!client) return null;
    const sub = await client.getSubscriberByUserId(userId);
    return sub?.user_ns ?? null;
  }

  async function resolveUserNsForOutbound(to: string): Promise<string> {
    const raw = to.replace(/^ig:/i, '').trim();
    if (!raw) throw new Error(`Invalid UChat target id: ${to}`);
    // user_ns в UChat обычно вида 'f123u456' (не чисто числовой); чисто числовой ID может быть Instagram user_id
    if (!/^\d+$/.test(raw)) return raw;
    await loadStore();
    const cached = userNsByUserId.get(raw);
    if (cached) return cached;
    if (client) {
      const sub = await client.getSubscriberByUserId(raw);
      if (sub?.user_ns) {
        rememberSubscriber({
          userNs: sub.user_ns,
          userId: raw,
          name: nonEmptyStr(sub.name) ?? undefined,
          username: nonEmptyStr(sub.username) ?? nonEmptyStr(sub.user_name) ?? undefined,
          updatedAt: Date.now(),
        });
        return sub.user_ns;
      }
    }
    throw new Error(`Cannot resolve UChat user_ns for numeric id: ${raw}`);
  }

  async function handleInbound(payload: UChatInboundPayload): Promise<void> {
    if (!enabled) return;

    const channelName = nonEmptyStr(payload.channel)?.toLowerCase();
    if (channelName && channelName !== 'instagram' && channelName !== 'ig') {
      log.debug('uchat inbound: не Instagram канал — пропущен', { channel: channelName });
      return;
    }

    if (
      payload.traffic === 'outgoing' ||
      payload.direction === 'outbound' ||
      isTruthyFlag(payload.from_me)
    ) {
      log.debug('uchat inbound: исходящее эхо отфильтровано');
      return;
    }

    if (isTruthyFlag(payload.is_paused) || isTruthyFlag(payload.bot_paused)) {
      log.info('uchat inbound: автоматизация в UChat на паузе — сообщение пропущено', {
        userNs: nonEmptyStr(payload.user_ns),
      });
      return;
    }

    const userNs = await resolveUserNsFromPayload(payload);
    if (!userNs) {
      log.warn('uchat inbound пропущен: отсутствует user_ns и не удалось определить по user_id');
      return;
    }

    await loadStore();
    const userId = nonEmptyStr(payload.user_id);
    const name = buildDisplayName(payload);
    const username =
      nonEmptyStr(payload.username) ??
      nonEmptyStr(payload.ig_username) ??
      nonEmptyStr(payload.user_name);
    rememberSubscriber({ userNs, userId, name, username, updatedAt: Date.now() });

    const incoming = normalize(payload, userNs);
    if (!incoming) {
      log.info('uchat inbound: пустое или неподдерживаемое сообщение', { userNs });
      return;
    }

    if (dedup.isDuplicate(incoming.id)) {
      log.debug('uchat inbound: дубликат пропущен', { id: incoming.id, userNs });
      return;
    }
    dedup.remember(incoming.id);

    if (!handler) {
      log.warn('uchat inbound: handler не зарегистрирован', { id: incoming.id, userNs });
      return;
    }

    try {
      log.info('Instagram inbound (UChat) получен и передан оркестратору', {
        id: incoming.id,
        from: incoming.from,
        kind: incoming.kind,
      });
      await handler(incoming);
    } catch (error) {
      log.error('Ошибка обработки Instagram inbound (UChat)', { id: incoming.id, error });
    }
  }

  return {
    onMessage(next: IncomingMessageHandler): void {
      handler = next;
    },

    getContactInfo(jid: string): { phone?: string; name?: string; username?: string } | undefined {
      const key = jid.replace(/^ig:/i, '').trim();
      const rec = byUserNs.get(key) ?? (userNsByUserId.has(key) ? byUserNs.get(userNsByUserId.get(key)!) : undefined);
      if (!rec || (!rec.name && !rec.username)) return undefined;
      return {
        ...(rec.name ? { name: rec.name } : {}),
        ...(rec.username ? { username: rec.username } : {}),
      };
    },

    async start(): Promise<void> {
      if (!enabled) {
        log.info('Instagram отключён (INSTAGRAM_ENABLED=false)');
        return;
      }
      await loadStore();
      setUChatInboundHandler(handleInbound);
      if (!client) {
        log.error('Instagram (UChat) не настроен: задайте UCHAT_API_TOKEN');
        return;
      }
      log.info('UChatInstagramAdapter запущен', {
        baseUrl: uchat.baseUrl,
        cachedSubscribers: byUserNs.size,
      });

      void client
        .getMe()
        .then((me) => log.info('UChat: токен подтверждён', { id: me.id, name: me.name }))
        .catch((error: unknown) =>
          log.error('UChat: проверка токена не прошла', {
            error: error instanceof Error ? error.message : String(error),
          }),
        );
    },

    async stop(): Promise<void> {
      setUChatInboundHandler(null);
      log.info('UChatInstagramAdapter остановлен');
    },

    async sendText(to: string, text: string): Promise<void> {
      if (!client) {
        log.warn('Instagram sendText пропущен: UChat клиент не активен', { to });
        return;
      }
      const userNs = await resolveUserNsForOutbound(to);
      try {
        for (const chunk of splitInstagramText(text)) {
          await client.sendText(userNs, chunk);
          log.info('Instagram sendText: отправлено через UChat', {
            userNs,
            textLen: chunk.length,
          });
        }
      } catch (error) {
        log.error('Ошибка отправки текста через UChat', {
          userNs,
          error: error instanceof Error ? error.message : String(error),
        });
        throw error;
      }
    },

    async sendVoice(to: string, audio: Uint8Array | Buffer): Promise<void> {
      if (!client) {
        log.warn('Instagram sendVoice пропущен: UChat клиент не активен', { to });
        return;
      }
      const userNs = await resolveUserNsForOutbound(to);
      const url = await prepareInstagramVoiceUrl(audio);
      try {
        await client.sendContent(userNs, {
          version: 'v1',
          content: {
            messages: [{ type: 'audio', url }],
          },
        });
        log.info('Instagram sendVoice: аудио отправлено через UChat', { userNs, url });
      } catch (error) {
        log.error('Ошибка отправки аудио через UChat', {
          userNs,
          error: error instanceof Error ? error.message : String(error),
        });
        throw error;
      }
    },

    async downloadMedia(message: IncomingMessage): Promise<MediaPayload> {
      const url = message.attachment?.url;
      if (!url) throw new Error(`UChat downloadMedia: нет URL вложения (${message.id})`);
      const res = await fetch(url, { signal: AbortSignal.timeout(MEDIA_DOWNLOAD_TIMEOUT_MS) });
      if (!res.ok) throw new Error(`UChat downloadMedia: HTTP ${res.status} (${message.id})`);
      return {
        data: new Uint8Array(await res.arrayBuffer()),
        mimeType:
          res.headers.get('content-type')?.split(';')[0]?.trim() ||
          message.attachment?.mimeType ||
          'application/octet-stream',
      };
    },
  };
}
