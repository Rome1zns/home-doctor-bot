// Внутренняя шина-мост для входящих вебхуков ChatPlace:
// admin/server.ts принимает POST /webhook/instagram/chatplace, а channels/chatplace.ts регистрирует обработчик.

export interface ChatPlaceInboundPayload {
  clientId?: string | number;
  client_id?: string | number;
  chatId?: string;
  chat_id?: string;
  username?: string;
  fullName?: string;
  full_name?: string;
  firstName?: string;
  first_name?: string;
  lastName?: string;
  last_name?: string;
  name?: string;
  text?: string;
  message?: string;
  lastInput?: string;
  last_input?: string;
  [key: string]: unknown;
}

export type ChatPlaceInboundHandler = (
  payload: ChatPlaceInboundPayload,
) => Promise<void> | void;

let handler: ChatPlaceInboundHandler | null = null;

export function setChatPlaceInboundHandler(next: ChatPlaceInboundHandler | null): void {
  handler = next;
}

export function getChatPlaceInboundHandler(): ChatPlaceInboundHandler | null {
  return handler;
}
