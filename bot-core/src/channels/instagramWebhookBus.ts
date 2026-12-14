// OWNER: PROMPT 2 (Каналы + Ingress + HTTP-сервер ядра).
//
// Внутренняя шина-мост: admin/server.ts принимает POST вебхука respond.io (Instagram Direct),
// а channels/instagram.ts регистрирует здесь обработчик (сверка с API + нормализация + onMessage).

type NumericId = number | string;

/** Вебхук respond.io (событие message.received и прочие). Поля сверяются с API, а не берутся на веру. */
export interface InstagramInboundPayload {
  event_type?: string;
  event_id?: string;
  contact?: { id?: NumericId; [key: string]: unknown };
  message?: {
    messageId?: NumericId;
    contactId?: NumericId;
    channelId?: NumericId;
    traffic?: string;
    timestamp?: number;
    [key: string]: unknown;
  };
  channel?: { id?: NumericId; source?: string; [key: string]: unknown };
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
