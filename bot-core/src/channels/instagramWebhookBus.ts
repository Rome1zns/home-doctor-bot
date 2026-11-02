// OWNER: PROMPT 2 (Каналы + Ingress + HTTP-сервер ядра).
//
// Внутренний шина-мост: admin/server.ts принимает POST вебхука Instagram/Manychat,
// а channels/instagram.ts регистрирует здесь обработчик (нормализация + эмит в onMessage).

export interface InstagramInboundPayload {
  subscriber_id?: number | string;
  sender_id?: number | string;
  user_id?: number | string;
  id?: number | string;
  text?: string;
  last_input_text?: string;
  name?: string;
  first_name?: string;
  last_name?: string;
  username?: string;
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
