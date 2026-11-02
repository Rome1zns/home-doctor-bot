// OWNER: PROMPT 2 (Каналы + Ingress + HTTP-сервер ядра).
//
// Нормализация payload WhatsApp Cloud API (вебхук) в общий формат IncomingMessage[]
// (ARCHITECTURE §3.2). Тип вложения → kind по МЕТАДАННЫМ (type), без распознавания содержимого
// (TZ §8.3). Один вебхук может нести несколько сообщений (entry[].changes[].value.messages[]).
// Нормализация Baileys живёт в channels/baileys.ts (там это завязано на типы Baileys).

import { z } from 'zod';
import type { MessageKind } from '../domain/index.js';
import type { IncomingMessage } from '../domain/index.js';
import type { NormalizeFn } from './types.js';

const mediaNodeSchema = z
  .object({
    id: z.string().optional(),
    mime_type: z.string().optional(),
    voice: z.boolean().optional(),
    filename: z.string().optional(),
    caption: z.string().optional(),
    // Маркеры анимации (gif). Cloud API не выделяет gif отдельным типом — приходит как video.
    animated: z.boolean().optional(),
    gif_playback: z.boolean().optional(),
  })
  .passthrough();

const cloudMessageSchema = z
  .object({
    from: z.string(),
    id: z.string(),
    timestamp: z.string().optional(),
    type: z.string(),
    text: z.object({ body: z.string() }).passthrough().optional(),
    image: mediaNodeSchema.optional(),
    audio: mediaNodeSchema.optional(),
    sticker: mediaNodeSchema.optional(),
    video: mediaNodeSchema.optional(),
    document: mediaNodeSchema.optional(),
  })
  .passthrough();

const cloudWebhookSchema = z
  .object({
    entry: z
      .array(
        z
          .object({
            changes: z
              .array(
                z
                  .object({
                    value: z
                      .object({ messages: z.array(cloudMessageSchema).optional() })
                      .passthrough(),
                  })
                  .passthrough(),
              )
              .optional(),
          })
          .passthrough(),
      )
      .optional(),
  })
  .passthrough();

type CloudMessage = z.infer<typeof cloudMessageSchema>;

/**
 * Cloud type → доменный MessageKind. gif Cloud API не выделяет отдельным типом — форварднутый
 * gif приходит как video (video/mp4). Если есть маркер анимации (animated/gif_playback) → gif
 * (позитивная реакция, без vision-затрат); иначе video/документ → image (принудительная эскалация).
 * Без маркера — безопасный фолбэк в эскалацию (лучше передать менеджеру, чем проигнорировать медиа).
 */
function cloudTypeToKind(message: CloudMessage): MessageKind | null {
  switch (message.type) {
    case 'text':
      return 'text';
    case 'audio':
      // Голосовое (voice:true) → Whisper. Форварднутый музыкальный/mp3-файл (voice:false или без
      // флага) НЕ голос — гнать его в Whisper нельзя; обрабатываем как неподдерживаемое вложение →
      // image (принудительная эскалация), по аналогии с video без gif-маркера.
      return message.audio?.voice === true ? 'voice' : 'image';
    case 'sticker':
      return 'sticker';
    case 'image':
      return 'image';
    case 'video':
      return message.video?.animated || message.video?.gif_playback ? 'gif' : 'image';
    case 'document':
      return 'image';
    default:
      // reaction / location / contacts / system / interactive — пока не обрабатываем.
      return null;
  }
}

/** Ссылка на медиа Cloud-сообщения для последующей выгрузки через Graph API. */
export function cloudMediaRef(message: CloudMessage): { id: string; mimeType?: string } | null {
  const node =
    message.image ?? message.audio ?? message.sticker ?? message.video ?? message.document;
  if (!node?.id) return null;
  return { id: node.id, mimeType: node.mime_type };
}

function toIncoming(message: CloudMessage): IncomingMessage | null {
  const kind = cloudTypeToKind(message);
  if (!kind) return null;

  const node =
    message.image ?? message.audio ?? message.sticker ?? message.video ?? message.document;
  const text = message.text?.body ?? node?.caption;
  const timestamp = message.timestamp ? Number(message.timestamp) * 1000 : Date.now();

  const incoming: IncomingMessage = {
    id: message.id,
    channel: 'whatsapp_cloud',
    from: message.from,
    kind,
    timestamp: Number.isFinite(timestamp) ? timestamp : Date.now(),
    raw: message,
  };
  if (text !== undefined) incoming.text = text;
  if (node) {
    incoming.attachment = {};
    if (node.mime_type !== undefined) incoming.attachment.mimeType = node.mime_type;
    if (node.filename !== undefined) incoming.attachment.fileName = node.filename;
  }
  return incoming;
}

export const normalizeWhatsAppCloud: NormalizeFn = (raw) => {
  const parsed = cloudWebhookSchema.safeParse(raw);
  if (!parsed.success) return [];

  const result: IncomingMessage[] = [];
  for (const entry of parsed.data.entry ?? []) {
    for (const change of entry.changes ?? []) {
      for (const message of change.value.messages ?? []) {
        const incoming = toIncoming(message);
        if (incoming) result.push(incoming);
      }
    }
  }
  return result;
};
