// OWNER: PROMPT 1 (фундамент) — ЗАМОРОЖЕНО. Не менять в промтах 2–12.
//
// Порт эскалации менеджеру. Уведомляет менеджера (WhatsApp MANAGER_WHATSAPP) и ставит
// bot_enabled=false по диалогу (TZ §11, ARCHITECTURE §3.7). Включение обратно — из CRM.

import type { Escalation } from './entities.js';
import type { EscalationReason } from './enums.js';
import type { Uuid } from './ids.js';

export interface EscalateInput {
  conversationId: Uuid;
  reason: EscalationReason;
  /** Пояснение для менеджера (что случилось/что нужно). */
  note?: string;
  /** Контекст для уведомления (имя клиента, последний запрос и т.п.). */
  context?: Record<string, unknown>;
}

export interface EscalationService {
  /**
   * Выполнить эскалацию: уведомить менеджера + выключить бота по диалогу + записать
   * escalations/events. Идемпотентна по активной эскалации диалога.
   */
  escalate(input: EscalateInput): Promise<Escalation>;

  /** Закрыть эскалацию (менеджер завершил). Включение бота — отдельно через ConversationService. */
  resolve(conversationId: Uuid): Promise<void>;
}
