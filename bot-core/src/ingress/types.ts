// OWNER: PROMPT 1 (фундамент) — ЗАМОРОЖЕНО. Не менять в промтах 2–12.
//
// Контракты ингресса: единая точка входа после адаптеров (ARCHITECTURE §3.2) —
// нормализация, дедуп, белый список, проверка подписи. Реализации — PROMPT 2.

import type { IncomingMessage } from '../domain/messaging.js';

/** Белый список разрешённых контактов (на тестах — один контакт, TZ §5). */
export interface Whitelist {
  /** Разрешён ли отправитель. Пустой список = разрешать всех (прод). */
  isAllowed(from: string): boolean;
}

/** Дедупликация входящих по id сообщения (Cloud API шлёт повторы, ARCHITECTURE §10). */
export interface DedupStore {
  /** Видели ли уже сообщение с таким id. */
  isDuplicate(messageId: string): boolean;
  /** Запомнить обработанный id. */
  remember(messageId: string): void;
}

/** Тип функции нормализации сырого payload канала в общий формат. */
export type NormalizeFn = (raw: unknown) => IncomingMessage[];

/** Тип функции проверки подписи Meta-вебхука (X-Hub-Signature-256). */
export type VerifySignatureFn = (
  rawBody: string | Buffer,
  signatureHeader: string | undefined,
  appSecret: string,
) => boolean;
