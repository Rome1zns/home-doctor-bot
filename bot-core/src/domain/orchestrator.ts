// OWNER: PROMPT 1 (фундамент) — ЗАМОРОЖЕНО. Не менять в промтах 2–12.
//
// Порты ядра: оркестратор сообщений и построитель системного промпта.
// Оркестратор (ARCHITECTURE §3.3): загрузить клиента+память → предобработка (Whisper,
// тип вложения) → проверить bot_enabled → модель с инструментами → выполнить вызовы →
// сохранить и ответить. Один диалог обрабатывается строго последовательно.

import type { Language } from './enums.js';
import type { IncomingMessage } from './messaging.js';

export interface MessageOrchestrator {
  /**
   * Обработать одно входящее сообщение от начала до конца. Регистрируется как
   * ChannelAdapter.onMessage handler. Не бросает наружу — ловит и логирует ошибки.
   */
  handle(message: IncomingMessage): Promise<void>;
}

/**
 * Контекст для сборки системного промпта под конкретный ответ.
 *
 * ВЛАДЕНИЕ ЯЗЫКОМ (TZ §7): язык клиента определяет ОРКЕСТРАТОР (PROMPT 11) и кладёт его в
 * PromptContext.language и ToolContext.language. Для голоса — из Transcript.language; для
 * текста — детектит сам либо ставит 'unknown' (валидное штатное значение: тогда модель просто
 * отвечает на языке клиента). Потребители (агент/инструменты/промпт) язык не передетектируют.
 *
 * ВЛАДЕНИЕ ЧАСАМИ МЕНЕДЖЕРА (TZ §11): managerOnline вычисляет ОРКЕСТРАТОР из
 * config.manager.{timezone,workStartHour,workEndHour} (текущее время в таймзоне). Влияет
 * ТОЛЬКО на финальный чек — ночью бот собирает заказ и удерживает клиента (ARCHITECTURE §6.Е).
 */
export interface PromptContext {
  /** Язык клиента — отвечать на нём (TZ §7). */
  language: Language;
  clientName?: string | null;
  /** Доступен ли менеджер сейчас (9–18) — влияет только на финальный чек (TZ §11). */
  managerOnline?: boolean;
}

export interface PromptBuilder {
  /** Собрать системный промпт (правила, тон, медграница, язык). */
  build(context: PromptContext): string;
}
