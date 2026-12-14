// InstagramAdapter — переключатель транспорта Instagram Direct:
//   MESSAGING_PROVIDER=chatplace -> ChatPlace MCP + webhook POST /webhook/instagram/chatplace
//   MESSAGING_PROVIDER=uchat     -> UChat REST API + webhook POST /webhooks/uchat
//   MESSAGING_PROVIDER=respond   -> respond.io Developer API v2 (дефолт до завершения миграции)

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
import {
  prepareInstagramVoiceUrl,
  registerInstagramVoiceRoute,
  splitInstagramText,
} from './igMediaHelper.js';
import {
  setInstagramInboundHandler,
  type InstagramInboundPayload,
} from './instagramWebhookBus.js';
import { createChatPlaceInstagramAdapter } from './chatplace.js';
import { createRespondIoClient, type RespondIoMessage } from './respondIoClient.js';
import { createUChatInstagramAdapter } from './uchat.js';

export interface InstagramAdapterDeps {
  config: AppConfig;
  logger: Logger;
}

const MEDIA_DOWNLOAD_TIMEOUT_MS = 30_000;
// Окно поиска активных контактов; с запасом перекрывает рестарты и сбои API.
const POLL_LOOKBACK_MS = 10 * 60 * 1000;
const POLL_MESSAGES_LIMIT = 20;
// В контейнере cwd=/app, ./data — примонтированный том: состояние переживает рестарт.
const POLL_STATE_PATH = path.resolve('data', '.respondio_poll_state.json');

const utcStamp = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');

function parseContactId(to: string): number {
  const contactId = Number(to.replace(/^ig:/i, '').trim());
  if (!Number.isInteger(contactId) || contactId <= 0) {
    throw new Error(`Invalid respond.io contact id: ${to}`);
  }
  return contactId;
}

export function createInstagramAdapter(deps: InstagramAdapterDeps): ChannelAdapter {
  if (deps.config.instagram.provider === 'chatplace') {
    return createChatPlaceInstagramAdapter(deps);
  }
  if (deps.config.instagram.provider === 'uchat') {
    return createUChatInstagramAdapter(deps);
  }

  const log = deps.logger.child({ channel: 'respond-io-instagram' });
  const { enabled, apiToken, channelId, pollIntervalMs } = deps.config.instagram;
  const client =
    enabled && apiToken && channelId !== null ? createRespondIoClient({ apiToken, logger: log }) : null;
  let handler: IncomingMessageHandler | null = null;
  // Последний учтённый messageId по контакту — чтобы опрос не передавал сообщение повторно.
  const watermarks = new Map<number, number>();
  let pollTimer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;

  registerInstagramVoiceRoute();

  function normalize(
    verified: RespondIoMessage,
    contactId: number,
    timestamp: number,
    raw: unknown,
  ): IncomingMessage | null {
    const base = {
      id: `rio_${verified.messageId}`,
      channel: 'instagram' as const,
      from: `ig:${contactId}`,
      timestamp,
      raw,
    };
    const content = verified.message;
    const url = content.attachment?.url;

    if (content.type === 'attachment' && url) {
      switch (content.attachment?.type) {
        case 'audio':
          return { ...base, kind: 'voice', attachment: { url } };
        case 'image':
          return { ...base, kind: 'image', attachment: { url } };
        case 'video':
          return { ...base, kind: 'image', attachment: { url, mimeType: 'video/mp4' } };
      }
    }
    if (content.type === 'sticker') return { ...base, kind: 'sticker' };

    const text = typeof content.text === 'string' ? content.text.trim() : '';
    return text ? { ...base, kind: 'text', text } : null;
  }

  async function handleInbound(payload: InstagramInboundPayload): Promise<void> {
    if (!client || channelId === null) return;
    if (payload.event_type !== 'message.received') return;

    const contactId = Number(payload.contact?.id ?? payload.message?.contactId);
    const messageId = Number(payload.message?.messageId);
    if (!contactId || !messageId) {
      log.warn('respond.io inbound пропущен: нет contactId/messageId', { eventId: payload.event_id });
      return;
    }
    if (Number(payload.message?.channelId ?? payload.channel?.id) !== channelId) {
      log.debug('respond.io inbound другого канала — пропущен', { eventId: payload.event_id });
      return;
    }

    // Подпись вебхуков respond.io публично не описана, поэтому подлинность подтверждаем через API:
    // сообщение по id есть в workspace, входящее, в нашем канале. Контент и URL медиа берём оттуда.
    let verified: RespondIoMessage;
    try {
      verified = await client.getMessage(contactId, messageId);
    } catch (error) {
      log.error('respond.io inbound: не удалось сверить сообщение через API', {
        contactId,
        messageId,
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    if (
      verified.traffic !== 'incoming' ||
      Number(verified.channelId) !== channelId ||
      Number(verified.contactId) !== contactId
    ) {
      log.warn('respond.io inbound отклонён: не прошёл сверку с API', { contactId, messageId });
      return;
    }

    await deliver(verified, contactId, payload.message?.timestamp ?? Date.now(), payload);
  }

  async function deliver(
    message: RespondIoMessage,
    contactId: number,
    timestamp: number,
    raw: unknown,
  ): Promise<void> {
    const incoming = normalize(message, contactId, timestamp, raw);
    if (!incoming) {
      log.info('respond.io inbound: неподдерживаемый тип сообщения', {
        messageId: message.messageId,
        type: message.message?.type,
      });
      return;
    }
    if (!handler) {
      log.warn('Instagram inbound: handler не зарегистрирован', { messageId: message.messageId, contactId });
      return;
    }

    try {
      log.info('Instagram inbound получен и передан оркестратору', {
        id: incoming.id,
        from: incoming.from,
        kind: incoming.kind,
      });
      await handler(incoming);
    } catch (error) {
      log.error('Ошибка обработки Instagram inbound сообщения', { messageId: message.messageId, error });
    }
  }

  async function loadWatermarks(): Promise<void> {
    try {
      const state = JSON.parse(await fsp.readFile(POLL_STATE_PATH, 'utf8')) as {
        watermarks?: Record<string, number>;
      };
      for (const [contactId, messageId] of Object.entries(state.watermarks ?? {})) {
        watermarks.set(Number(contactId), Number(messageId));
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        log.warn('respond.io polling: состояние не прочитано, начинаем с нуля', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  async function saveWatermarks(): Promise<void> {
    await fsp.mkdir(path.dirname(POLL_STATE_PATH), { recursive: true });
    const tmp = `${POLL_STATE_PATH}.tmp`;
    await fsp.writeFile(tmp, JSON.stringify({ watermarks: Object.fromEntries(watermarks) }));
    await fsp.rename(tmp, POLL_STATE_PATH);
  }

  /** Новые входящие контакта в нашем канале, по возрастанию messageId. */
  function pendingIncoming(messages: RespondIoMessage[], contactId: number): RespondIoMessage[] {
    const ours = messages
      .filter((m) => Number(m.channelId) === channelId)
      .sort((a, b) => a.messageId - b.messageId);
    const watermark = watermarks.get(contactId);
    if (watermark !== undefined) {
      return ours.filter((m) => m.traffic === 'incoming' && m.messageId > watermark);
    }
    // Контакт ещё не встречался: берём только неотвеченный хвост, а не всю старую переписку.
    let lastOutgoing = -1;
    ours.forEach((m, i) => {
      if (m.traffic === 'outgoing') lastOutgoing = i;
    });
    return ours.slice(lastOutgoing + 1).filter((m) => m.traffic === 'incoming');
  }

  async function pollOnce(): Promise<void> {
    if (!client) return;
    const contacts = await client.listContactsActiveSince(utcStamp(Date.now() - POLL_LOOKBACK_MS));
    for (const contact of contacts) {
      if (stopped) return;
      const contactId = Number(contact.id);
      const messages = await client.listMessages(contactId, POLL_MESSAGES_LIMIT);
      const pending = pendingIncoming(messages, contactId);
      const latest = messages
        .filter((m) => Number(m.channelId) === channelId)
        .reduce((max, m) => Math.max(max, m.messageId), watermarks.get(contactId) ?? 0);

      // Сначала передаём, потом фиксируем: при сбое лучше повтор, чем потерянный вопрос клиента.
      for (const message of pending) {
        const timestamp = typeof message['timestamp'] === 'number' ? message['timestamp'] : Date.now();
        await deliver(message, contactId, timestamp, message);
      }
      if (latest > (watermarks.get(contactId) ?? 0)) {
        watermarks.set(contactId, latest);
        await saveWatermarks();
      }
    }
  }

  function schedulePoll(): void {
    if (stopped) return;
    pollTimer = setTimeout(() => {
      pollOnce()
        .catch((error: unknown) =>
          log.error('respond.io polling: цикл опроса не выполнен', {
            error: error instanceof Error ? error.message : String(error),
          }),
        )
        .finally(schedulePoll);
    }, pollIntervalMs);
  }

  return {
    onMessage(next: IncomingMessageHandler): void {
      handler = next;
    },

    async start(): Promise<void> {
      if (!enabled) {
        log.info('Instagram отключён (INSTAGRAM_ENABLED=false)');
        return;
      }
      if (!client) {
        log.error('Instagram не запущен: задайте RESPOND_IO_API_TOKEN и RESPOND_IO_CHANNEL_ID');
        return;
      }
      setInstagramInboundHandler(handleInbound);
      stopped = false;
      if (pollIntervalMs > 0) {
        await loadWatermarks();
        schedulePoll();
      }
      log.info('InstagramAdapter (respond.io) запущен', {
        channelId,
        pollIntervalMs,
        knownContacts: watermarks.size,
      });

      // Проверка токена и канала без блокировки старта (WhatsApp стартует в том же Promise.all).
      void client
        .listChannels()
        .then((channels) => {
          const own = channels.find((c) => c.id === channelId);
          if (own) log.info('respond.io: канал подтверждён', { channelId, name: own.name, source: own.source });
          else log.error('respond.io: канал RESPOND_IO_CHANNEL_ID не найден в workspace', { channelId });
        })
        .catch((error: unknown) =>
          log.error('respond.io: проверка токена не прошла', {
            error: error instanceof Error ? error.message : String(error),
          }),
        );
    },

    async stop(): Promise<void> {
      stopped = true;
      if (pollTimer) clearTimeout(pollTimer);
      setInstagramInboundHandler(null);
      log.info('InstagramAdapter остановлен');
    },

    async sendText(to: string, text: string): Promise<void> {
      if (!client || channelId === null) {
        log.warn('Instagram sendText пропущен: канал respond.io не активен', { to });
        return;
      }
      const contactId = parseContactId(to);
      try {
        for (const chunk of splitInstagramText(text)) {
          const { messageId } = await client.sendMessage(contactId, channelId, { type: 'text', text: chunk });
          log.info('Instagram sendText: отправлено через respond.io', {
            contactId,
            messageId,
            textLen: chunk.length,
          });
        }
      } catch (error) {
        log.error('Ошибка отправки текста через respond.io', {
          contactId,
          error: error instanceof Error ? error.message : String(error),
        });
        throw error;
      }
    },

    async sendVoice(to: string, audio: Uint8Array | Buffer): Promise<void> {
      if (!client || channelId === null) {
        log.warn('Instagram sendVoice пропущен: канал respond.io не активен', { to });
        return;
      }
      const contactId = parseContactId(to);
      const url = await prepareInstagramVoiceUrl(audio);
      try {
        const { messageId } = await client.sendMessage(contactId, channelId, {
          type: 'attachment',
          attachment: { type: 'audio', url },
        });
        log.info('Instagram sendVoice: аудио отправлено через respond.io', { contactId, messageId, url });
      } catch (error) {
        log.error('Ошибка отправки аудио через respond.io', {
          contactId,
          error: error instanceof Error ? error.message : String(error),
        });
        throw error;
      }
    },

    async downloadMedia(message: IncomingMessage): Promise<MediaPayload> {
      const url = message.attachment?.url;
      if (!url) throw new Error(`Instagram downloadMedia: нет URL вложения (${message.id})`);
      const res = await fetch(url, { signal: AbortSignal.timeout(MEDIA_DOWNLOAD_TIMEOUT_MS) });
      if (!res.ok) throw new Error(`Instagram downloadMedia: HTTP ${res.status} (${message.id})`);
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
