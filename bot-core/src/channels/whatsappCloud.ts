// OWNER: PROMPT 2 (Каналы + Ingress + HTTP-сервер ядра).
//
// WhatsAppCloudAdapter — ПРОДАКШН-канал (этап после тестов). Приём: вебхук поднимает admin-сервер
// (проверка verify-token и подписи), распарсенный payload приходит сюда через cloudWebhookBus →
// нормализация (ingress) → dedup → whitelist → handler. Отправка: Graph API (config.whatsappCloud).
// Активируется по CHANNEL=whatsapp_cloud, когда заданы креды Meta. Локально сейчас не запускается.

import type { AppConfig } from '../config/env.js';
import type { Logger } from '../config/logger.js';
import type {
  ChannelAdapter,
  IncomingMessage,
  IncomingMessageHandler,
  MediaPayload,
} from '../domain/index.js';
import { createDedupStore } from '../ingress/dedup.js';
import { createWhitelist } from '../ingress/whitelist.js';
import { cloudMediaRef, normalizeWhatsAppCloud } from '../ingress/normalize.js';
import { coreHttpServer } from '../admin/coreHttpServer.js';
import { setCloudInboundHandler } from './cloudWebhookBus.js';

/** Версия Graph API (не секрет — обычная константа версии REST). */
const GRAPH_API_VERSION = 'v21.0';
const GRAPH_BASE = `https://graph.facebook.com/${GRAPH_API_VERSION}`;
const REQUEST_TIMEOUT_MS = 20_000;

export interface WhatsAppCloudAdapterDeps {
  config: AppConfig;
  logger: Logger;
}

async function fetchWithTimeout(input: string, init: RequestInit): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    return await fetch(input, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

export function createWhatsAppCloudAdapter(deps: WhatsAppCloudAdapterDeps): ChannelAdapter {
  const { config } = deps;
  const log = deps.logger.child({ adapter: 'whatsapp_cloud' });
  const whitelist = createWhitelist({ config });
  const dedup = createDedupStore({ logger: deps.logger });

  let handler: IncomingMessageHandler | null = null;

  const token = (): string => {
    const value = config.whatsappCloud.token;
    if (!value) throw new Error('WhatsAppCloud: WHATSAPP_CLOUD_TOKEN не задан');
    return value;
  };
  const phoneNumberId = (): string => {
    const value = config.whatsappCloud.phoneNumberId;
    if (!value) throw new Error('WhatsAppCloud: WHATSAPP_PHONE_NUMBER_ID не задан');
    return value;
  };

  async function processInbound(payload: unknown): Promise<void> {
    const messages = normalizeWhatsAppCloud(payload);
    for (const incoming of messages) {
      // Белый список → дедуп (чтобы dedup-окно не засорялось чужими контактами).
      if (!whitelist.isAllowed(incoming.from)) {
        log.debug('контакт не в белом списке — игнор', { from: incoming.from });
        continue;
      }
      if (dedup.isDuplicate(incoming.id)) {
        log.debug('пропуск дубликата', { id: incoming.id });
        continue;
      }
      dedup.remember(incoming.id);

      const currentHandler = handler;
      if (!currentHandler) {
        log.warn('handler не зарегистрирован, сообщение пропущено', { id: incoming.id });
        continue;
      }
      try {
        await currentHandler(incoming);
      } catch (error) {
        log.error('ошибка обработки входящего', { id: incoming.id, error });
      }
    }
  }

  async function graphSend(body: Record<string, unknown>): Promise<void> {
    const res = await fetchWithTimeout(`${GRAPH_BASE}/${phoneNumberId()}/messages`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token()}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ messaging_product: 'whatsapp', ...body }),
    });
    if (!res.ok) {
      const snippet = (await res.text()).slice(0, 300);
      throw new Error(`WhatsAppCloud Graph API ${res.status}: ${snippet}`);
    }
  }

  return {
    onMessage(next: IncomingMessageHandler): void {
      handler = next;
      log.debug('onMessage handler зарегистрирован');
    },

    async start(): Promise<void> {
      // Принимаем распарсенный вебхук от admin-сервера через шину.
      setCloudInboundHandler((payload) => processInbound(payload));
      // Гарантируем, что HTTP-сервер ядра поднят (idempotent — admin мог уже поднять).
      await coreHttpServer.listen(config.port, deps.logger);
      log.info('WhatsAppCloud адаптер активен (приём через вебхук admin-сервера)', {
        port: config.port,
      });
    },

    async stop(): Promise<void> {
      setCloudInboundHandler(null);
      await coreHttpServer.close();
      log.info('WhatsAppCloud адаптер остановлен');
    },

    async sendText(to: string, text: string): Promise<void> {
      await graphSend({ to, type: 'text', text: { body: text, preview_url: false } });
    },

    async sendReaction(to: string, messageId: string, emoji: string): Promise<void> {
      await graphSend({ to, type: 'reaction', reaction: { message_id: messageId, emoji } });
    },

    async downloadMedia(message: IncomingMessage): Promise<MediaPayload> {
      const ref = cloudMediaRef(message.raw as Parameters<typeof cloudMediaRef>[0]);
      if (!ref) throw new Error('WhatsAppCloud.downloadMedia: в сообщении нет медиа-ссылки');

      // Шаг 1: получить временный URL медиа по его id.
      const metaRes = await fetchWithTimeout(`${GRAPH_BASE}/${ref.id}`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${token()}` },
      });
      if (!metaRes.ok) {
        throw new Error(`WhatsAppCloud media meta ${metaRes.status}`);
      }
      const meta = (await metaRes.json()) as { url?: string; mime_type?: string };
      if (!meta.url) throw new Error('WhatsAppCloud media meta без url');

      // Шаг 2: скачать байты по временному URL (тоже с Bearer-токеном).
      const binRes = await fetchWithTimeout(meta.url, {
        method: 'GET',
        headers: { Authorization: `Bearer ${token()}` },
      });
      if (!binRes.ok) throw new Error(`WhatsAppCloud media download ${binRes.status}`);

      const data = new Uint8Array(await binRes.arrayBuffer());
      return { data, mimeType: meta.mime_type ?? ref.mimeType ?? 'application/octet-stream' };
    },
  };
}
