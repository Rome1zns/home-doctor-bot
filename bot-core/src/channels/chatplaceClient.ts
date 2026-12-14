// Клиент ChatPlace MCP (https://mcp.chatplace.io/mcp) по JSON-RPC 2.0.
// Поддерживает сессию Mcp-Session-Id (с авто-реинициализацией), лимит 60 req/min и ретраи 429/5xx.

import type { Logger } from '../config/logger.js';

export const CHATPLACE_DEFAULT_MCP_URL = 'https://mcp.chatplace.io/mcp';
const MAX_RETRIES = 3;
const MAX_BACKOFF_MS = 10_000;
const MAX_RETRY_AFTER_MS = 30_000;
const REQUEST_TIMEOUT_MS = 20_000;
// Запас ниже лимита компании в ChatPlace (x-ratelimit-limit: 60 req/min).
const RATE_WINDOW_MS = 60_000;
const MAX_REQUESTS_PER_WINDOW = 50;

export interface ChatPlaceBot {
  id: string;
  name?: string;
  username?: string;
  platform?: {
    id?: string;
    name?: string;
    label?: string;
  };
}

export interface ChatPlaceChat {
  id: string;
  clientId: string;
  clientName?: string;
  status?: number;
  statusName?: string;
  type?: number;
  typeName?: string;
  lastMessageAt?: number;
}

export interface ChatPlaceChatsPage {
  items: ChatPlaceChat[];
  lastItemId?: string;
  lastItemTimestamp?: string | number;
  hasNextItems?: boolean;
}

export interface ChatPlaceMediaFile {
  type?: number;
  typeName?: string;
  url?: string;
  name?: string;
}

export interface ChatPlaceMessage {
  id: string;
  side?: string;
  message?: string | null;
  isRead?: boolean;
  createdAt?: number;
  messageType?: number;
  messageTypeName?: string;
  mediaFiles?: ChatPlaceMediaFile[];
}

export class ChatPlaceApiError extends Error {
  constructor(
    readonly status: number,
    readonly body: string,
  ) {
    super(`ChatPlace MCP ${status}: ${body.slice(0, 500)}`);
    this.name = 'ChatPlaceApiError';
  }
}

export interface ChatPlaceClient {
  listBots(): Promise<ChatPlaceBot[]>;
  listChats(opts?: {
    limit?: number;
    lastItemId?: string;
    lastItemTimestamp?: string | number;
  }): Promise<ChatPlaceChatsPage>;
  getChat(chatId: string): Promise<ChatPlaceChat | null>;
  getChatMessages(
    chatId: string,
    opts?: { page?: number; limit?: number },
  ): Promise<ChatPlaceMessage[]>;
  openChat(chatId: string): Promise<void>;
  sendTextMessage(chatId: string, text: string): Promise<void>;
}

export interface ChatPlaceClientDeps {
  apiToken: string;
  logger: Logger;
  mcpUrl?: string;
  /** Отключает или переопределяет лимит запросов в окне (для unit-тестов). */
  maxRequestsPerMinute?: number;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const backoffMs = (attempt: number) => Math.min(1_000 * 2 ** attempt, MAX_BACKOFF_MS);

function retryAfterMs(header: string | null): number | null {
  const seconds = header ? Number.parseInt(header, 10) : NaN;
  return Number.isFinite(seconds) && seconds >= 0
    ? Math.min(seconds * 1_000, MAX_RETRY_AFTER_MS)
    : null;
}

function parseJsonRpcResponse(rawText: string, contentType: string | null): Record<string, unknown> {
  if (contentType && contentType.toLowerCase().includes('text/event-stream')) {
    const lines = rawText.split(/\r?\n/);
    let lastData = '';
    for (const line of lines) {
      if (line.startsWith('data:')) {
        const part = line.slice(5).trim();
        if (part) lastData = part;
      }
    }
    if (lastData) {
      return JSON.parse(lastData) as Record<string, unknown>;
    }
  }
  return (rawText ? JSON.parse(rawText) : {}) as Record<string, unknown>;
}

export function createChatPlaceClient(deps: ChatPlaceClientDeps): ChatPlaceClient {
  const mcpUrl = (deps.mcpUrl ?? CHATPLACE_DEFAULT_MCP_URL).replace(/\/+$/, '');
  const log = deps.logger;
  const maxPerMinute = deps.maxRequestsPerMinute ?? MAX_REQUESTS_PER_WINDOW;

  let sessionId: string | null = null;
  let initPromise: Promise<string> | null = null;
  let nextRpcId = 1;
  const requestTimestamps: number[] = [];

  async function acquireRateSlot(): Promise<void> {
    if (maxPerMinute <= 0) return;
    for (;;) {
      const now = Date.now();
      while (requestTimestamps.length > 0 && now - requestTimestamps[0]! >= RATE_WINDOW_MS) {
        requestTimestamps.shift();
      }
      if (requestTimestamps.length < maxPerMinute) {
        requestTimestamps.push(now);
        return;
      }
      const waitMs = Math.max(50, RATE_WINDOW_MS - (now - requestTimestamps[0]!) + 25);
      log.debug('chatplace: пауза перед запросом (rate limit защита)', { waitMs });
      await sleep(waitMs);
    }
  }

  async function rawRpc(
    method: string,
    params: Record<string, unknown>,
    currentSid: string | null,
  ): Promise<{ status: number; sessionHeader: string | null; data: Record<string, unknown>; rawText: string; headers: Headers }> {
    await acquireRateSlot();
    const headers: Record<string, string> = {
      Authorization: `Bearer ${deps.apiToken}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'User-Agent': 'HomeDoctorBot/1.0',
    };
    if (currentSid) {
      headers['Mcp-Session-Id'] = currentSid;
    }
    const res = await fetch(mcpUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: nextRpcId++,
        method,
        params,
      }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const rawText = await res.text();
    let data: Record<string, unknown> = {};
    if (res.ok && rawText) {
      try {
        data = parseJsonRpcResponse(rawText, res.headers.get('content-type'));
      } catch {
        data = {};
      }
    }
    return {
      status: res.status,
      sessionHeader: res.headers.get('mcp-session-id') ?? res.headers.get('Mcp-Session-Id'),
      data,
      rawText,
      headers: res.headers,
    };
  }

  async function ensureSession(forceNew = false): Promise<string> {
    if (sessionId && !forceNew) return sessionId;
    if (initPromise && !forceNew) return initPromise;

    initPromise = (async () => {
      try {
        const res = await rawRpc(
          'initialize',
          {
            protocolVersion: '2024-11-05',
            capabilities: {},
            clientInfo: { name: 'home-doctor-bot', version: '1.0.0' },
          },
          null,
        );
        if (res.status < 200 || res.status >= 300) {
          throw new ChatPlaceApiError(res.status, res.rawText);
        }
        const sid = res.sessionHeader?.trim();
        if (!sid) {
          throw new ChatPlaceApiError(500, 'ChatPlace MCP initialize не вернул Mcp-Session-Id');
        }
        sessionId = sid;
        return sid;
      } finally {
        initPromise = null;
      }
    })();

    return initPromise;
  }

  async function callTool<T>(name: string, args: Record<string, unknown> = {}): Promise<T> {
    let reinitialized = false;

    for (let attempt = 0; ; attempt++) {
      let sid: string;
      try {
        sid = await ensureSession(reinitialized);
      } catch (error) {
        if (attempt >= MAX_RETRIES) throw error;
        await sleep(backoffMs(attempt));
        continue;
      }

      let res: Awaited<ReturnType<typeof rawRpc>>;
      try {
        res = await rawRpc('tools/call', { name, arguments: args }, sid);
      } catch (error) {
        if (attempt >= MAX_RETRIES) throw error;
        const delayMs = backoffMs(attempt);
        log.warn('chatplace: сетевая ошибка MCP, повтор', {
          tool: name,
          attempt: attempt + 1,
          delayMs,
          error: error instanceof Error ? error.message : String(error),
        });
        await sleep(delayMs);
        continue;
      }

      if ((res.status === 404 || res.status === 400) && !reinitialized) {
        // Истёкшая или неизвестная MCP-сессия: сбрасываем и переинициализируем.
        sessionId = null;
        reinitialized = true;
        continue;
      }

      if (res.status >= 200 && res.status < 300) {
        const rpcError = res.data['error'] as { code?: number; message?: string } | undefined;
        if (rpcError) {
          const msg = rpcError.message ?? JSON.stringify(rpcError);
          if (/session/i.test(msg) && !reinitialized) {
            sessionId = null;
            reinitialized = true;
            continue;
          }
          throw new ChatPlaceApiError(res.status, msg);
        }

        const result = (res.data['result'] ?? {}) as {
          isError?: boolean;
          content?: Array<{ type?: string; text?: string }>;
        };
        const text = result.content?.find((c) => typeof c.text === 'string')?.text ?? '';
        if (result.isError) {
          throw new ChatPlaceApiError(422, text || 'ChatPlace MCP tool error');
        }
        if (!text) return {} as T;
        try {
          return JSON.parse(text) as T;
        } catch {
          return text as unknown as T;
        }
      }

      const retryable = res.status === 429 || res.status >= 500;
      if (retryable && attempt < MAX_RETRIES) {
        const delayMs = retryAfterMs(res.headers.get('retry-after')) ?? backoffMs(attempt);
        log.warn('chatplace: временная ошибка MCP, повтор', {
          tool: name,
          status: res.status,
          attempt: attempt + 1,
          delayMs,
        });
        await sleep(delayMs);
        continue;
      }

      throw new ChatPlaceApiError(res.status, res.rawText);
    }
  }

  return {
    async listBots(): Promise<ChatPlaceBot[]> {
      const res = await callTool<ChatPlaceBot[] | { items?: ChatPlaceBot[] }>('bots_list');
      if (Array.isArray(res)) return res;
      return Array.isArray(res?.items) ? res.items : [];
    },

    async listChats(opts = {}): Promise<ChatPlaceChatsPage> {
      const args: Record<string, unknown> = {};
      if (opts.limit !== undefined) args['limit'] = opts.limit;
      if (opts.lastItemId !== undefined) args['lastItemId'] = opts.lastItemId;
      if (opts.lastItemTimestamp !== undefined) args['lastItemTimestamp'] = opts.lastItemTimestamp;
      const res = await callTool<ChatPlaceChatsPage>('chats_list', args);
      return {
        items: Array.isArray(res?.items) ? res.items : [],
        lastItemId: res?.lastItemId,
        lastItemTimestamp: res?.lastItemTimestamp,
        hasNextItems: res?.hasNextItems,
      };
    },

    async getChat(chatId: string): Promise<ChatPlaceChat | null> {
      const res = await callTool<ChatPlaceChat | null>('chats_get', { chatId });
      return res && typeof res === 'object' && typeof res.id === 'string' ? res : null;
    },

    async getChatMessages(chatId: string, opts = {}): Promise<ChatPlaceMessage[]> {
      const args: Record<string, unknown> = { chatId };
      if (opts.page !== undefined) args['page'] = opts.page;
      if (opts.limit !== undefined) args['limit'] = opts.limit;
      const res = await callTool<ChatPlaceMessage[] | { items?: ChatPlaceMessage[] }>(
        'chats_messages',
        args,
      );
      if (Array.isArray(res)) return res;
      return Array.isArray(res?.items) ? res.items : [];
    },

    async openChat(chatId: string): Promise<void> {
      await callTool('chats_open', { chatId });
    },

    async sendTextMessage(chatId: string, text: string): Promise<void> {
      await callTool('chats_send_message', { chatId, text });
    },
  };
}
