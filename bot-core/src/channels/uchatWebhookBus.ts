// Внутренняя шина-мост для входящих вебхуков UChat:
// admin/server.ts принимает POST /webhooks/uchat, а channels/uchat.ts регистрирует обработчик.

export interface UChatAttachmentPayload {
  type?: string;
  url?: string;
  mime_type?: string;
  mimeType?: string;
  [key: string]: unknown;
}

export interface UChatInboundPayload {
  channel?: string;
  user_ns?: string;
  user_id?: string | number;
  first_name?: string;
  last_name?: string;
  name?: string;
  username?: string;
  ig_username?: string;
  user_name?: string;
  last_input_text?: string;
  text?: string;
  message?: string | { text?: string; type?: string; url?: string; [key: string]: unknown };
  message_id?: string | number;
  last_message_id?: string | number;
  timestamp?: string | number;
  traffic?: string;
  direction?: string;
  from_me?: boolean | string;
  is_paused?: boolean | number | string;
  bot_paused?: boolean | number | string;
  attachment_type?: string;
  attachment_url?: string;
  attachments?: UChatAttachmentPayload[];
  [key: string]: unknown;
}

export type UChatInboundHandler = (payload: UChatInboundPayload) => Promise<void> | void;

let handler: UChatInboundHandler | null = null;

export function setUChatInboundHandler(next: UChatInboundHandler | null): void {
  handler = next;
}

export function getUChatInboundHandler(): UChatInboundHandler | null {
  return handler;
}
