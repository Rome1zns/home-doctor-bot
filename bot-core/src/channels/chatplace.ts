// ChatPlaceInstagramAdapter — канал Instagram Direct через ChatPlace:
//   - Ingress: входящий вебхук POST /webhook/instagram/chatplace (из блока «Интеграция с API» по триггеру «Сообщение в Директ»)
//   - Добор сообщений/вложений/оператора и Egress: асинхронный ChatPlace MCP (https://mcp.chatplace.io/mcp)
//   - Без исходящего TTS: ответы в Instagram отправляются текстом (входящие голос/фото/видео распознаются через STT/Vision).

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
import { splitInstagramText } from './igMediaHelper.js';
import {
  createChatPlaceClient,
  type ChatPlaceClient,
  type ChatPlaceMediaFile,
  type ChatPlaceMessage,
} from './chatplaceClient.js';
import {
  setChatPlaceInboundHandler,
  type ChatPlaceInboundPayload,
} from './chatplaceWebhookBus.js';

export type ChatPlaceManagerMessageHandler = (event: {
  channel: 'instagram';
  from: string;
  text: string;
}) => Promise<void> | void;

export interface ChatPlaceSubscriberRecord {
  clientId: string;
  chatId?: string;
  name?: string;
  username?: string;
  lastSeenMsgId?: string;
  chatType?: string;
  updatedAt: number;
}

export interface ChatPlaceAdapterDeps {
  config: AppConfig;
  logger: Logger;
  /** Опциональная инъекция MCP-клиента для unit-тестов. */
  client?: ChatPlaceClient;
  /** Опциональный путь кэша подписчиков (для тестов). */
  storePath?: string;
  /** Пауза перед повторной выборкой сообщений при пустом хвосте после вебхука (мс). */
  messageFetchRetryMs?: number;
}

const MEDIA_DOWNLOAD_TIMEOUT_MS = 30_000;
const DEFAULT_STORE_PATH = path.resolve('data', '.chatplace_subscribers.json');
const DEFAULT_FETCH_RETRY_MS = 600;
const MAX_CHAT_SEARCH_PAGES = 3;
const BOT_ECHO_TTL_MS = 120_000;
const COLD_START_LOOKBACK_SEC = 10 * 60;
const DEDUP_WINDOW_MS = 10_000;

function nonEmptyStr(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (/^\{\{[\s\S]*\}\}$/.test(trimmed)) return undefined;
  return trimmed.length > 0 ? trimmed : undefined;
}

function isHttpUrl(url: string | undefined): url is string {
  return Boolean(url && /^https?:\/\//i.test(url));
}

function buildDisplayName(payload: ChatPlaceInboundPayload): string | undefined {
  const full = nonEmptyStr(payload.fullName) ?? nonEmptyStr(payload.full_name) ?? nonEmptyStr(payload.name);
  if (full) return full;
  const first = nonEmptyStr(payload.firstName) ?? nonEmptyStr(payload.first_name);
  const last = nonEmptyStr(payload.lastName) ?? nonEmptyStr(payload.last_name);
  const joined = [first, last].filter(Boolean).join(' ').trim();
  return joined || undefined;
}

function pickHttpAttachment(mediaFiles: readonly ChatPlaceMediaFile[] | undefined): ChatPlaceMediaFile | null {
  if (!Array.isArray(mediaFiles)) return null;
  for (const file of mediaFiles) {
    if (file && isHttpUrl(nonEmptyStr(file.url))) {
      return file;
    }
  }
  return null;
}

function normalizeEchoText(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

export function createChatPlaceInstagramAdapter(
  deps: ChatPlaceAdapterDeps,
): ChannelAdapter & {
  getContactInfo(jid: string): { phone?: string; name?: string; username?: string } | undefined;
  onManagerMessage(handler: ChatPlaceManagerMessageHandler): void;
} {
  const log = deps.logger.child({ channel: 'chatplace-instagram' });
  const { enabled, chatplace } = deps.config.instagram;
  const storePath = deps.storePath ?? DEFAULT_STORE_PATH;
  const retryDelayMs = deps.messageFetchRetryMs ?? DEFAULT_FETCH_RETRY_MS;

  const client: ChatPlaceClient | null =
    deps.client ??
    (enabled && chatplace.apiToken
      ? createChatPlaceClient({
          apiToken: chatplace.apiToken,
          mcpUrl: chatplace.mcpUrl,
          logger: log,
        })
      : null);

  let handler: IncomingMessageHandler | null = null;
  let managerHandler: ChatPlaceManagerMessageHandler | null = null;
  const dedup = createDedupStore({ logger: log });
  const byClientId = new Map<string, ChatPlaceSubscriberRecord>();
  const clientQueues = new Map<string, Promise<void>>();
  const recentBotSent = new Map<string, Array<{ text: string; sentAt: number }>>();
  let storeLoaded = false;

  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  function runForClient(clientId: string, task: () => Promise<void>): Promise<void> {
    const prev = clientQueues.get(clientId) ?? Promise.resolve();
    const next = prev.then(task, task);
    const settled = next.then(
      () => {},
      () => {},
    );
    clientQueues.set(clientId, settled);
    void settled.then(() => {
      if (clientQueues.get(clientId) === settled) clientQueues.delete(clientId);
    });
    return next;
  }

  function recordBotSent(clientId: string, text: string): void {
    const now = Date.now();
    const list = (recentBotSent.get(clientId) ?? []).filter((e) => now - e.sentAt < BOT_ECHO_TTL_MS);
    list.push({ text: normalizeEchoText(text), sentAt: now });
    recentBotSent.set(clientId, list);
  }

  function wasRecentlySentByBot(clientId: string, text: string | null | undefined): boolean {
    if (!text) return false;
    const norm = normalizeEchoText(text);
    if (!norm) return false;
    const now = Date.now();
    const list = (recentBotSent.get(clientId) ?? []).filter((e) => now - e.sentAt < BOT_ECHO_TTL_MS);
    recentBotSent.set(clientId, list);
    return list.some((e) => e.text === norm);
  }

  async function loadStore(): Promise<void> {
    if (storeLoaded) return;
    storeLoaded = true;
    try {
      const raw = await fsp.readFile(storePath, 'utf8');
      const parsed = JSON.parse(raw) as ChatPlaceSubscriberRecord[];
      if (Array.isArray(parsed)) {
        for (const rec of parsed) {
          if (rec && typeof rec.clientId === 'string' && rec.clientId) {
            byClientId.set(rec.clientId, rec);
          }
        }
      }
    } catch {
      // Первый старт — файла кэша ещё нет.
    }
  }

  async function persistStore(): Promise<void> {
    try {
      await fsp.mkdir(path.dirname(storePath), { recursive: true });
      await fsp.writeFile(storePath, JSON.stringify([...byClientId.values()], null, 2));
    } catch (error) {
      log.warn('chatplace: не удалось сохранить кэш подписчиков', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  function rememberSubscriber(patch: Partial<ChatPlaceSubscriberRecord> & { clientId: string }): ChatPlaceSubscriberRecord {
    const prev = byClientId.get(patch.clientId);
    const merged: ChatPlaceSubscriberRecord = {
      clientId: patch.clientId,
      chatId: patch.chatId ?? prev?.chatId,
      name: patch.name ?? prev?.name,
      username: patch.username ?? prev?.username,
      lastSeenMsgId: patch.lastSeenMsgId ?? prev?.lastSeenMsgId,
      chatType: patch.chatType ?? prev?.chatType,
      updatedAt: patch.updatedAt ?? Date.now(),
    };
    const changed =
      !prev ||
      prev.chatId !== merged.chatId ||
      prev.name !== merged.name ||
      prev.username !== merged.username ||
      prev.lastSeenMsgId !== merged.lastSeenMsgId ||
      prev.chatType !== merged.chatType;
    byClientId.set(patch.clientId, merged);
    if (changed) void persistStore();
    return merged;
  }

  async function resolveChatId(clientId: string): Promise<ChatPlaceSubscriberRecord | null> {
    await loadStore();
    const cached = byClientId.get(clientId);
    if (cached?.chatId) return cached;
    if (!client) return cached ?? null;

    let lastItemId: string | undefined;
    let lastItemTimestamp: string | number | undefined;
    for (let page = 0; page < MAX_CHAT_SEARCH_PAGES; page++) {
      const res = await client.listChats({
        limit: 30,
        ...(lastItemId ? { lastItemId } : {}),
        ...(lastItemTimestamp ? { lastItemTimestamp } : {}),
      });
      for (const chat of res.items) {
        if (chat.clientId) {
          rememberSubscriber({
            clientId: chat.clientId,
            chatId: chat.id,
            chatType: chat.typeName,
            ...(chat.clientName && !byClientId.get(chat.clientId)?.name ? { name: chat.clientName } : {}),
          });
        }
      }
      const found = byClientId.get(clientId);
      if (found?.chatId) return found;
      if (!res.hasNextItems || !res.lastItemId) break;
      lastItemId = res.lastItemId;
      lastItemTimestamp = res.lastItemTimestamp;
    }
    return byClientId.get(clientId) ?? null;
  }

  function normalizeMessage(msg: ChatPlaceMessage, clientId: string): IncomingMessage | null {
    const timestamp =
      typeof msg.createdAt === 'number' && Number.isFinite(msg.createdAt)
        ? msg.createdAt < 1e12
          ? msg.createdAt * 1000
          : msg.createdAt
        : Date.now();
    const text = nonEmptyStr(msg.message);
    const attachment = pickHttpAttachment(msg.mediaFiles);
    const id = `cp_${msg.id}`;
    const base = {
      id,
      channel: 'instagram' as const,
      from: `ig:${clientId}`,
      timestamp,
      raw: msg,
    };

    if (attachment && isHttpUrl(nonEmptyStr(attachment.url))) {
      const url = attachment.url!;
      const typeName = (attachment.typeName ?? '').toLowerCase();
      if (
        typeName.includes('audio') ||
        typeName.includes('voice') ||
        /\.(ogg|oga|opus|mp3|m4a|wav|aac)(\?|$)/i.test(url)
      ) {
        return { ...base, kind: 'voice', attachment: { url } };
      }
      if (typeName.includes('sticker')) {
        return { ...base, kind: 'sticker' };
      }
      if (typeName.includes('video') || /\.(mp4|mov|webm)(\?|$)/i.test(url)) {
        return { ...base, kind: 'image', text, attachment: { url, mimeType: 'video/mp4' } };
      }
      return { ...base, kind: 'image', text, attachment: { url } };
    }

    // Стикер/лайк без HTTP URL
    const msgType = (msg.messageTypeName ?? '').toLowerCase();
    if (!text && msgType.includes('sticker')) {
      return { ...base, kind: 'sticker' };
    }

    return text ? { ...base, kind: 'text', text } : null;
  }

  function extractUnseenMessages(
    messagesNewestFirst: ChatPlaceMessage[],
    lastSeenMsgId: string | undefined,
  ): ChatPlaceMessage[] {
    const ordered = [...messagesNewestFirst].reverse();
    if (ordered.length === 0) return [];
    if (lastSeenMsgId) {
      const idx = ordered.findIndex((m) => m.id === lastSeenMsgId);
      if (idx >= 0) {
        return ordered.slice(idx + 1);
      }
    }
    // Холодный старт или lastSeenMsgId не попал в окно: берём свежие сообщения после последнего ответа не-client (либо хвост до 10 мин).
    const cutoffSec = Math.floor(Date.now() / 1000) - COLD_START_LOOKBACK_SEC;
    let startIdx = ordered.length;
    for (let i = ordered.length - 1; i >= 0; i--) {
      const m = ordered[i]!;
      const created = m.createdAt ?? 0;
      if (created > 0 && created < cutoffSec) break;
      startIdx = i;
      if (m.side !== 'client') break;
    }
    // Если самый конец — сообщение клиента, а перед ним было свежее сообщение оператора, оставим и его (чтобы проверить автопаузу), иначе только клиентские.
    return ordered.slice(startIdx);
  }

  async function deliverIncoming(incoming: IncomingMessage): Promise<void> {
    if (dedup.isDuplicate(incoming.id)) {
      log.debug('chatplace inbound: дубликат пропущен', { id: incoming.id, from: incoming.from });
      return;
    }
    dedup.remember(incoming.id);
    if (!handler) {
      log.warn('chatplace inbound: handler не зарегистрирован', { id: incoming.id });
      return;
    }
    try {
      log.info('Instagram inbound (ChatPlace) получен и передан оркестратору', {
        id: incoming.id,
        from: incoming.from,
        kind: incoming.kind,
      });
      await handler(incoming);
    } catch (error) {
      log.error('Ошибка обработки Instagram inbound (ChatPlace)', { id: incoming.id, error });
    }
  }

  async function handleInbound(payload: ChatPlaceInboundPayload): Promise<void> {
    if (!enabled) return;
    const clientId = nonEmptyStr(payload.clientId) ?? nonEmptyStr(payload.client_id);
    if (!clientId) {
      log.warn('chatplace inbound пропущен: отсутствует clientId');
      return;
    }

    await runForClient(clientId, async () => {
      await loadStore();
      const name = buildDisplayName(payload);
      const username = nonEmptyStr(payload.username);
      const payloadChatId = nonEmptyStr(payload.chatId) ?? nonEmptyStr(payload.chat_id);
      rememberSubscriber({
        clientId,
        ...(payloadChatId ? { chatId: payloadChatId } : {}),
        ...(name ? { name } : {}),
        ...(username ? { username } : {}),
        updatedAt: Date.now(),
      });

      const fallbackText =
        nonEmptyStr(payload.text) ??
        nonEmptyStr(payload.message) ??
        nonEmptyStr(payload.lastInput) ??
        nonEmptyStr(payload.last_input);

      if (!client) {
        log.warn('chatplace inbound: MCP-клиент не настроен (CHATPLACE_API_TOKEN не задан)', { clientId });
        return;
      }

      const rec = await resolveChatId(clientId);
      if (!rec?.chatId) {
        log.warn('chatplace inbound: не удалось найти chatId для clientId', { clientId });
        if (fallbackText) {
          const ts = Date.now();
          const bucket = Math.floor(ts / DEDUP_WINDOW_MS);
          const hash = createHash('sha256').update(`${clientId}|${fallbackText}|${bucket}`).digest('hex').slice(0, 16);
          await deliverIncoming({
            id: `cp_${hash}`,
            channel: 'instagram',
            from: `ig:${clientId}`,
            kind: 'text',
            text: fallbackText,
            timestamp: ts,
            raw: payload,
          });
        }
        return;
      }

      let rawMessages = await client.getChatMessages(rec.chatId, { limit: 15 });
      let unseen = extractUnseenMessages(rawMessages, rec.lastSeenMsgId);
      const hasClientMsg = unseen.some((m) => m.side === 'client');

      // Если вебхук прилетел быстрее, чем сообщение появилось в chats_messages — одна короткая повторная выборка.
      if (!hasClientMsg && retryDelayMs > 0) {
        await sleep(retryDelayMs);
        rawMessages = await client.getChatMessages(rec.chatId, { limit: 15 });
        unseen = extractUnseenMessages(rawMessages, rec.lastSeenMsgId);
      }

      if (unseen.length === 0) {
        if (fallbackText) {
          const ts = Date.now();
          const bucket = Math.floor(ts / DEDUP_WINDOW_MS);
          const hash = createHash('sha256').update(`${clientId}|${fallbackText}|${bucket}`).digest('hex').slice(0, 16);
          await deliverIncoming({
            id: `cp_${hash}`,
            channel: 'instagram',
            from: `ig:${clientId}`,
            kind: 'text',
            text: fallbackText,
            timestamp: ts,
            raw: payload,
          });
        } else {
          log.info('chatplace inbound: новых сообщений в chats_messages нет', {
            clientId,
            chatId: rec.chatId,
            fetchedCount: rawMessages.length,
            lastSeenMsgId: rec.lastSeenMsgId ?? null,
          });
        }
        return;
      }

      for (const msg of unseen) {
        rememberSubscriber({ clientId, lastSeenMsgId: msg.id, updatedAt: Date.now() });

        if (msg.side !== 'client') {
          if (wasRecentlySentByBot(clientId, msg.message)) {
            log.debug('chatplace: эхо собственного ответа бота пропущено', { clientId, msgId: msg.id });
            continue;
          }
          log.info('chatplace: обнаружен ручной ответ оператора в чате', {
            clientId,
            msgId: msg.id,
            side: msg.side ?? 'unknown',
          });
          if (managerHandler) {
            try {
              await managerHandler({
                channel: 'instagram',
                from: `ig:${clientId}`,
                text: msg.message ?? '',
              });
            } catch (err) {
              log.warn('chatplace: ошибка обработчика onManagerMessage', { clientId, err });
            }
          }
          continue;
        }

        const incoming = normalizeMessage(msg, clientId);
        if (!incoming) {
          log.info('chatplace inbound: неподдерживаемое или пустое сообщение', {
            clientId,
            msgId: msg.id,
            messageTypeName: msg.messageTypeName,
          });
          continue;
        }
        await deliverIncoming(incoming);
      }
    });
  }

  return {
    onMessage(next: IncomingMessageHandler): void {
      handler = next;
    },

    onManagerMessage(next: ChatPlaceManagerMessageHandler): void {
      managerHandler = next;
    },

    getContactInfo(jid: string): { phone?: string; name?: string; username?: string } | undefined {
      const key = jid.replace(/^ig:/i, '').trim();
      const rec = byClientId.get(key);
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
      setChatPlaceInboundHandler(handleInbound);
      if (!client) {
        log.error('Instagram (ChatPlace) не настроен: задайте CHATPLACE_API_TOKEN');
        return;
      }
      log.info('ChatPlaceInstagramAdapter запущен', {
        mcpUrl: chatplace.mcpUrl,
        botId: chatplace.botId ?? 'auto',
        cachedSubscribers: byClientId.size,
      });

      void client
        .listBots()
        .then((bots) => {
          const igBots = bots.filter((b) => b.platform?.label === 'instagram');
          const own = chatplace.botId ? bots.find((b) => b.id === chatplace.botId) : igBots[0];
          if (own) {
            log.info('ChatPlace: MCP токен подтверждён', {
              botId: own.id,
              username: own.username ?? own.name,
            });
          } else {
            log.warn('ChatPlace: MCP токен валиден, но Instagram-бот не найден', { botsCount: bots.length });
          }
        })
        .catch((error: unknown) =>
          log.error('ChatPlace: проверка MCP токена не прошла', {
            error: error instanceof Error ? error.message : String(error),
          }),
        );
    },

    async stop(): Promise<void> {
      setChatPlaceInboundHandler(null);
      log.info('ChatPlaceInstagramAdapter остановлен');
    },

    async sendText(to: string, text: string): Promise<void> {
      if (!client) {
        log.warn('Instagram sendText пропущен: ChatPlace клиент не активен', { to });
        return;
      }
      const clientId = to.replace(/^ig:/i, '').trim();
      if (!clientId) throw new Error(`Invalid ChatPlace target id: ${to}`);

      const rec = await resolveChatId(clientId);
      if (!rec?.chatId) {
        throw new Error(`ChatPlace: не найден chatId для clientId=${clientId}`);
      }
      const chatId = rec.chatId;

      if (rec.chatType !== 'open') {
        await client.openChat(chatId);
        rememberSubscriber({ clientId, chatId, chatType: 'open' });
      }

      try {
        for (const chunk of splitInstagramText(text)) {
          recordBotSent(clientId, chunk);
          try {
            await client.sendTextMessage(chatId, chunk);
          } catch (err) {
            // Если чат был закрыт со стороны ChatPlace — открываем и повторяем 1 раз.
            await client.openChat(chatId);
            rememberSubscriber({ clientId, chatId, chatType: 'open' });
            await client.sendTextMessage(chatId, chunk);
          }
          log.info('Instagram sendText: отправлено через ChatPlace', {
            clientId,
            chatId,
            textLen: chunk.length,
          });
        }
      } catch (error) {
        log.error('Ошибка отправки текста через ChatPlace', {
          clientId,
          chatId,
          error: error instanceof Error ? error.message : String(error),
        });
        throw error;
      }
    },

    async downloadMedia(message: IncomingMessage): Promise<MediaPayload> {
      const url = message.attachment?.url;
      if (!url) throw new Error(`ChatPlace downloadMedia: нет URL вложения (${message.id})`);
      const res = await fetch(url, { signal: AbortSignal.timeout(MEDIA_DOWNLOAD_TIMEOUT_MS) });
      if (!res.ok) throw new Error(`ChatPlace downloadMedia: HTTP ${res.status} (${message.id})`);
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
