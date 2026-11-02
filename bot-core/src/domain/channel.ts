// OWNER: PROMPT 1 (фундамент) — ЗАМОРОЖЕНО. Не менять в промтах 2–12.
//
// Порт канала связи. Реализации: BaileysAdapter (тест), WhatsAppCloudAdapter (прод),
// InstagramAdapter (позже). Ядро зависит только от этого интерфейса (Ports & Adapters).

import type { IncomingMessage } from './messaging.js';

/** Обработчик входящего сообщения. Регистрируется оркестратором. */
export type IncomingMessageHandler = (message: IncomingMessage) => Promise<void>;

/** Скачанные байты медиа-вложения (для Whisper и т.п.). */
export interface MediaPayload {
  data: Uint8Array;
  mimeType: string;
}

export interface ChannelAdapter {
  /**
   * Подписка на входящие сообщения. Адаптер вызывает handler на каждое нормализованное
   * сообщение. Должен вызываться ДО start(). Реализация ловит исключения handler и логирует,
   * не роняя сокет/вебхук.
   */
  onMessage(handler: IncomingMessageHandler): void;

  /** Запуск адаптера (Baileys: соединение+QR; Cloud API: HTTP-вебхук). Резолвится по готовности. */
  start(): Promise<void>;

  /** Корректная остановка (закрыть сокет/сервер, сбросить буферы). */
  stop(): Promise<void>;

  /** Отправить текст. `to` — идентификатор получателя в канале. */
  sendText(to: string, text: string): Promise<void>;

  /**
   * Скачать байты медиа для сообщения. Канонический способ получить вложение: Baileys отдаёт
   * зашифрованный поток, Cloud API — media-id, поэтому байты добывает адаптер (у него сокет/доступ
   * к Graph API), а не оркестратор. Оркестратор зовёт downloadMedia ТОЛЬКО для kind='voice'
   * (→ Whisper). Реальное фото (kind='image') не скачивается — идёт принудительная эскалация
   * (TZ §8.3). Поле IncomingMessage.attachment.data — лишь опциональный быстрый путь (hint),
   * полагаться на него нельзя.
   */
  downloadMedia(message: IncomingMessage): Promise<MediaPayload>;

  /** Индикатор «печатает…» (опционально, не все каналы поддерживают). */
  sendTyping?(to: string): Promise<void>;

  /**
   * Отправить голосовое аудиосообщение (WhatsApp PTT). Опционально.
   */
  sendVoice?(to: string, audio: Uint8Array | Buffer): Promise<void>;

  /**
   * Эмодзи-реакция на сообщение (для стикеров/gif — TZ §8.3). Опционально: не все каналы умеют.
   * КОНТРАКТНЫЙ ФОЛЛБЭК для оркестратора: если sendReaction отсутствует, на стикер/gif
   * отвечать позитивным эмодзи через sendText — позитивная реакция должна быть всегда.
   */
  sendReaction?(to: string, messageId: string, emoji: string): Promise<void>;
}
