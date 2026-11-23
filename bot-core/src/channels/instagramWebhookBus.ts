// OWNER: PROMPT 2 (Каналы + Ingress + HTTP-сервер ядра).
//
// Внутренняя шина-мост: admin/server.ts принимает POST вебхука Inrō (Instagram Direct),
// а channels/instagram.ts регистрирует здесь обработчик (нормализация + эмит в onMessage).

export interface InroContact {
  id: number;
  username?: string;
  name?: string;
  [key: string]: unknown;
}

export interface InroMessage {
  id: number | string;
  content?: string;
  message_type?: string;
  received?: boolean;
  received_at?: string;
  [key: string]: unknown;
}

/**
 * Inrō шлёт вебхук конвертом {event, data:{contact, message}}; тестовые доставки из
 * их API приходят плоско, без обёртки — {contact, message}. Обрабатываем оба вида.
 */
export interface InstagramInboundPayload {
  event?: string;
  data?: { contact?: InroContact; message?: InroMessage };
  contact?: InroContact;
  message?: InroMessage;
  [key: string]: unknown;
}

export type InstagramInboundHandler = (payload: InstagramInboundPayload) => Promise<void> | void;

let handler: InstagramInboundHandler | null = null;

export function setInstagramInboundHandler(next: InstagramInboundHandler | null): void {
  handler = next;
}

export function getInstagramInboundHandler(): InstagramInboundHandler | null {
  return handler;
}
