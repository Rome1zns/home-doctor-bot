// Клиент UChat REST API (https://www.uchat.com.au/api).
// Используется как транспортный слой для Instagram Direct (замена respond.io).
// Ретраи на 429/5xx/сетевые ошибки: Retry-After, иначе экспоненциальная задержка.

import type { Logger } from '../config/logger.js';

export const UCHAT_DEFAULT_BASE_URL = 'https://www.uchat.com.au/api';
const MAX_RETRIES = 3;
const MAX_BACKOFF_MS = 10_000;
const MAX_RETRY_AFTER_MS = 30_000;
const REQUEST_TIMEOUT_MS = 15_000;

export interface UChatMe {
  id: number;
  name: string;
  email: string;
}

export interface UChatSubscriber {
  user_ns: string;
  user_id?: string | null;
  name?: string | null;
  first_name?: string | null;
  last_name?: string | null;
  user_name?: string | null;
  username?: string | null;
  last_interaction?: number | string | null;
  is_paused?: boolean | number | null;
  [key: string]: unknown;
}

export type UChatContentMessage =
  | { type: 'text'; text: string }
  | { type: 'image' | 'audio' | 'video' | 'file'; url: string };

export interface UChatSendContentPayload {
  version: 'v1';
  content: {
    messages: UChatContentMessage[];
  };
}

export class UChatApiError extends Error {
  constructor(
    readonly status: number,
    readonly body: string,
  ) {
    super(`UChat API ${status}: ${body.slice(0, 500)}`);
    this.name = 'UChatApiError';
  }
}

export interface UChatClient {
  getMe(): Promise<UChatMe>;
  getSubscriberByUserNs(userNs: string): Promise<UChatSubscriber | null>;
  getSubscriberByUserId(userId: string): Promise<UChatSubscriber | null>;
  sendText(userNs: string, text: string): Promise<void>;
  sendContent(userNs: string, data: UChatSendContentPayload, sendAsAgent?: boolean): Promise<void>;
  pauseBot(userNs: string, minutes: number): Promise<void>;
  resumeBot(userNs: string): Promise<void>;
  addTagByName(userNs: string, tagName: string): Promise<void>;
}

export interface UChatClientDeps {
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

export function createUChatClient(deps: UChatClientDeps): UChatClient {
  const baseUrl = (deps.baseUrl ?? UCHAT_DEFAULT_BASE_URL).replace(/\/+$/, '');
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
        log.warn('uchat: сетевая ошибка, повтор', {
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
      if (res.ok) {
        if (!text) return {} as T;
        const parsed = JSON.parse(text) as T & { status?: string; message?: string };
        if (parsed && typeof parsed === 'object' && parsed.status === 'error') {
          throw new UChatApiError(res.status, text);
        }
        return parsed;
      }

      const retryable = res.status === 429 || res.status >= 500;
      if (!retryable || attempt >= MAX_RETRIES) throw new UChatApiError(res.status, text);

      const delayMs = retryAfterMs(res.headers.get('retry-after')) ?? backoffMs(attempt);
      log.warn('uchat: временная ошибка API, повтор', {
        method,
        path,
        status: res.status,
        attempt: attempt + 1,
        delayMs,
      });
      await sleep(delayMs);
    }
  }

  async function getSubscriber(path: string): Promise<UChatSubscriber | null> {
    try {
      const res = await request<{ data?: UChatSubscriber | UChatSubscriber[] }>('GET', path);
      const data = res.data;
      if (Array.isArray(data)) return data[0] ?? null;
      if (data && typeof data === 'object' && typeof data.user_ns === 'string') return data;
      return null;
    } catch (error) {
      if (error instanceof UChatApiError && error.status === 404) return null;
      throw error;
    }
  }

  return {
    getMe: () => request<UChatMe>('GET', '/me'),

    getSubscriberByUserNs: (userNs) =>
      getSubscriber(`/subscriber/get-info?user_ns=${encodeURIComponent(userNs)}`),

    getSubscriberByUserId: (userId) =>
      getSubscriber(`/subscriber/get-info-by-user-id?user_id=${encodeURIComponent(userId)}`),

    sendText: async (userNs, content) => {
      // Отправляем через /subscriber/send-content с send_as_agent=0 (от имени бота), иначе
      // /subscriber/send-text в UChat помечается как сообщение агента (type='agent') и включает
      // автопаузу Live Chat на 30 минут, блокируя все следующие входящие сообщения клиента.
      await request('POST', '/subscriber/send-content', {
        user_ns: userNs,
        send_as_agent: 0,
        data: {
          version: 'v1',
          content: {
            messages: [{ type: 'text', text: content }],
          },
        },
      });
    },

    sendContent: async (userNs, data, sendAsAgent = false) => {
      await request('POST', '/subscriber/send-content', {
        user_ns: userNs,
        send_as_agent: sendAsAgent ? 1 : 0,
        data,
      });
    },

    pauseBot: async (userNs, minutes) => {
      await request('POST', '/subscriber/pause-bot', { user_ns: userNs, minutes });
    },

    resumeBot: async (userNs) => {
      await request('POST', '/subscriber/resume-bot', { user_ns: userNs });
    },

    addTagByName: async (userNs, tagName) => {
      await request('POST', '/subscriber/add-tag-by-name', { user_ns: userNs, tag_name: tagName });
    },
  };
}
