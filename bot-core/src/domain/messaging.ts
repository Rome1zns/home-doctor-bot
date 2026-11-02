// OWNER: PROMPT 1 (фундамент) — ЗАМОРОЖЕНО. Не менять в промтах 2–12.
//
// Единый формат сообщений между каналами и ядром. Адаптеры каналов нормализуют свой
// протокол в IncomingMessage; ядро никогда не видит «сырой» Baileys/Cloud API.

import type { Channel, MessageKind } from './enums.js';

/**
 * Бинарное/ссылочное вложение (голос, стикер, gif, фото). Все поля опциональны —
 * канонический способ получить байты медиа: `ChannelAdapter.downloadMedia(message)`.
 * `data`/`url`/`mimeType` здесь — лишь быстрый путь (hint), если канал заполнил их сразу.
 */
export interface MessageAttachment {
  mimeType?: string;
  /** Прямая ссылка на медиа (если канал отдаёт URL). */
  url?: string;
  /** Скачанные байты, если канал отдал их сразу. Иначе — ChannelAdapter.downloadMedia. */
  data?: Uint8Array;
  /** Длительность для голосовых, сек. */
  durationSec?: number;
  /** Размер в байтах, если известен. */
  sizeBytes?: number;
  /** Имя файла, если известно. */
  fileName?: string;
}

/**
 * Нормализованное входящее сообщение. Один формат для Baileys/Cloud API/Instagram.
 * Поле `kind` определяет дальнейшую обработку (TZ §8.3, §8.4).
 */
export interface IncomingMessage {
  /** Идентификатор сообщения в канале — ключ дедупликации (ingress/dedup). */
  id: string;
  channel: Channel;
  /** Идентификатор отправителя в канале (WhatsApp JID/номер). */
  from: string;
  kind: MessageKind;
  /** Текст (для kind=text) либо подпись к медиа, если есть. */
  text?: string;
  /** Вложение для kind ∈ {voice, sticker, gif, image}. */
  attachment?: MessageAttachment;
  /** Время отправки в канале (epoch ms). */
  timestamp: number;
  /** Сырой объект канала — для отладки и проверки подписи. Ядро им не пользуется. */
  raw?: unknown;
}

/** Тип исходящего сообщения от бота. Сейчас бот отвечает только текстом (TZ §8.4). */
export type OutgoingMessageKind = 'text' | 'reaction';

/** Нормализованное исходящее сообщение. Адаптер переводит его в формат канала. */
export interface OutgoingMessage {
  /** Идентификатор получателя в канале. */
  to: string;
  kind: OutgoingMessageKind;
  /** Текст ответа (для kind=text). */
  text?: string;
  /** Эмодзи-реакция (для kind=reaction, ответ на стикер/gif — TZ §8.3). */
  emoji?: string;
  /** id исходного сообщения, на которое отвечаем/реагируем (если канал поддерживает). */
  replyTo?: string;
}
