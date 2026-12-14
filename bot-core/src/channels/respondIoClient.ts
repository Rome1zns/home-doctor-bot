// OWNER: PROMPT 2 (Каналы + Ingress + HTTP-сервер ядра).
//
// Клиент respond.io Developer API v2 — тот же REST, который оборачивает @respond-io/mcp-server.
// Ретраи на 429/5xx/сетевые ошибки: Retry-After, иначе экспоненциальная задержка.

import type { Logger } from '../config/logger.js';

const API_BASE_URL = 'https://api.respond.io/v2';
const MAX_RETRIES = 3;
const MAX_BACKOFF_MS = 10_000;
const MAX_RETRY_AFTER_MS = 30_000;
const REQUEST_TIMEOUT_MS = 15_000;

export type RespondIoAttachmentType = 'image' | 'video' | 'audio' | 'file';

export type RespondIoOutgoingMessage =
  | { type: 'text'; text: string }
  | { type: 'attachment'; attachment: { type: RespondIoAttachmentType; url: string } };

export interface RespondIoMessageContent {
  type: string;
  text?: string;
  attachment?: { type?: string; url?: string; [key: string]: unknown };
  [key: string]: unknown;
}

export interface RespondIoMessage {
  messageId: number;
  contactId: number;
  channelId: number;
  traffic: 'incoming' | 'outgoing';
  message: RespondIoMessageContent;
  [key: string]: unknown;
}

export interface RespondIoChannel {
  id: number;
  name: string;
  source: string;
}

export interface RespondIoContact {
  id: number;
  [key: string]: unknown;
}

const MAX_CONTACT_PAGES = 10;

export class RespondIoApiError extends Error {
  constructor(
    readonly status: number,
    readonly body: string,
  ) {
    super(`respond.io API ${status}: ${body.slice(0, 500)}`);
    this.name = 'RespondIoApiError';
  }
}

export interface RespondIoClient {
  sendMessage(
    contactId: number,
    channelId: number,
    message: RespondIoOutgoingMessage,
  ): Promise<{ messageId: number }>;
  getMessage(contactId: number, messageId: number): Promise<RespondIoMessage>;
  listMessages(contactId: number, limit?: number): Promise<RespondIoMessage[]>;
  listChannels(): Promise<RespondIoChannel[]>;
  /** Контакты, у которых была активность после `sinceUtc` («YYYY-MM-DD HH:mm:ss», UTC). */
  listContactsActiveSince(sinceUtc: string): Promise<RespondIoContact[]>;
}

export interface RespondIoClientDeps {
  apiToken: string;
  logger: Logger;
  baseUrl?: string;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const backoffMs = (attempt: number) => Math.min(1_000 * 2 ** attempt, MAX_BACKOFF_MS);

function retryAfterMs(header: string | null): number | null {
  const seconds = header ? Number.parseInt(header, 10) : NaN;
  return Number.isFinite(seconds) && seconds >= 0 ? Math.min(seconds * 1_000, MAX_RETRY_AFTER_MS) : null;
}

export function createRespondIoClient(deps: RespondIoClientDeps): RespondIoClient {
  const baseUrl = (deps.baseUrl ?? API_BASE_URL).replace(/\/+$/, '');
  const log = deps.logger;

  async function request<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      let res: Response;
      try {
        res = await fetch(`${baseUrl}${path}`, {
          method,
          headers: {
            Authorization: `Bearer ${deps.apiToken}`,
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
      } catch (error) {
        if (attempt >= MAX_RETRIES) throw error;
        const delayMs = backoffMs(attempt);
        log.warn('respond.io: сетевая ошибка, повтор', {
          method,
          path,
          attempt: attempt + 1,
          delayMs,
          error: error instanceof Error ? error.message : String(error),
        });
        await sleep(delayMs);
        continue;
      }

      const text = await res.text();
      if (res.ok) return (text ? JSON.parse(text) : {}) as T;

      const retryable = res.status === 429 || res.status >= 500;
      if (!retryable || attempt >= MAX_RETRIES) throw new RespondIoApiError(res.status, text);

      const delayMs = retryAfterMs(res.headers.get('retry-after')) ?? backoffMs(attempt);
      log.warn('respond.io: временная ошибка API, повтор', {
        method,
        path,
        status: res.status,
        attempt: attempt + 1,
        delayMs,
      });
      await sleep(delayMs);
    }
  }

  return {
    sendMessage: (contactId, channelId, message) =>
      request('POST', `/contact/id:${contactId}/message`, { channelId, message }),

    getMessage: (contactId, messageId) =>
      request('GET', `/contact/id:${contactId}/message/${messageId}`),

    listMessages: async (contactId, limit = 20) => {
      const page = await request<{ items?: RespondIoMessage[] }>(
        'GET',
        `/contact/id:${contactId}/message/list?limit=${limit}`,
      );
      return page.items ?? [];
    },

    listChannels: async () => {
      const page = await request<{ items?: RespondIoChannel[] }>('GET', '/space/channel?limit=100');
      return page.items ?? [];
    },

    listContactsActiveSince: async (sinceUtc) => {
      const body = {
        search: '',
        timezone: 'UTC',
        filter: {
          $and: [
            {
              category: 'contactField',
              field: 'lastInteractionTime',
              operator: 'isTimestampAfter',
              value: sinceUtc,
            },
          ],
        },
      };
      const contacts: RespondIoContact[] = [];
      let cursorId: string | null = null;
      for (let page = 0; page < MAX_CONTACT_PAGES; page++) {
        const query: string = cursorId ? `&cursorId=${encodeURIComponent(cursorId)}` : '';
        const res: { items?: RespondIoContact[]; pagination?: { next?: string | null } } = await request(
          'POST',
          `/contact/list?limit=100${query}`,
          body,
        );
        contacts.push(...(res.items ?? []));
        const next = res.pagination?.next;
        cursorId = next ? new URL(next, `${baseUrl}/`).searchParams.get('cursorId') : null;
        if (!cursorId) break;
      }
      return contacts;
    },
  };
}
