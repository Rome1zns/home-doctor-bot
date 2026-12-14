import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AppConfig } from '../../config/env.js';
import { createLogger } from '../../config/logger.js';
import type { IncomingMessage } from '../../domain/index.js';
import { createChatPlaceInstagramAdapter } from '../chatplace.js';
import {
  ChatPlaceApiError,
  createChatPlaceClient,
  type ChatPlaceClient,
} from '../chatplaceClient.js';
import { getChatPlaceInboundHandler, setChatPlaceInboundHandler } from '../chatplaceWebhookBus.js';
import { createCompositeAdapter } from '../composite.js';
import { createInstagramAdapter } from '../instagram.js';

function makeLogger() {
  return createLogger({ level: 'error', sink: () => {} });
}

function makeConfig(provider: 'chatplace' | 'uchat' | 'respond' = 'chatplace'): AppConfig {
  return {
    instagram: {
      enabled: true,
      provider,
      apiToken: null,
      channelId: null,
      webhookSecret: null,
      pollIntervalMs: 0,
      uchat: { apiToken: null, baseUrl: 'https://www.uchat.com.au/api', webhookSecret: null },
      chatplace: {
        apiToken: 'cpk_test_token',
        mcpUrl: 'https://mcp.chatplace.io/mcp',
        botId: 'bot-ig-1',
        webhookSecret: 'cp-hook-secret',
      },
    },
  } as unknown as AppConfig;
}

const tempDirs: string[] = [];

afterEach(() => {
  setChatPlaceInboundHandler(null);
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('ChatPlaceClient (MCP JSON-RPC 2.0)', () => {
  it('инициализирует сессию один раз, кэширует Mcp-Session-Id и вызывает tools/call', async () => {
    const calls: Array<{ method: string; sid: string | null }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          id: number;
          method: string;
          params?: Record<string, unknown>;
        };
        const headers = (init?.headers ?? {}) as Record<string, string>;
        calls.push({ method: body.method, sid: headers['Mcp-Session-Id'] ?? null });
        if (body.method === 'initialize') {
          return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: {} }), {
            status: 200,
            headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': 'sid-1' },
          });
        }
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              isError: false,
              content: [{ type: 'text', text: JSON.stringify([{ id: 'bot-1', username: '@dom_doktor_tdk' }]) }],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }),
    );

    const client = createChatPlaceClient({ apiToken: 'cpk_test', logger: makeLogger() });
    const bots = await client.listBots();
    await client.openChat('chat-1');

    expect(bots).toHaveLength(1);
    expect(bots[0]?.username).toBe('@dom_doktor_tdk');
    expect(calls).toEqual([
      { method: 'initialize', sid: null },
      { method: 'tools/call', sid: 'sid-1' },
      { method: 'tools/call', sid: 'sid-1' },
    ]);
  });

  it('переинициализирует сессию при 404 и бросает ChatPlaceApiError при isError=true', async () => {
    let sessionStep = 0;
    let firstToolsCall = true;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          id: number;
          method: string;
          params?: { name?: string };
        };
        if (body.method === 'initialize') {
          sessionStep++;
          return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: {} }), {
            status: 200,
            headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': `sid-${sessionStep}` },
          });
        }
        if (firstToolsCall) {
          firstToolsCall = false;
          return new Response('session expired', { status: 404 });
        }
        if (body.params?.name === 'chats_send_message') {
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: body.id,
              result: { isError: true, content: [{ type: 'text', text: 'chat closed' }] },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: { isError: false, content: [{ type: 'text', text: '{"items":[]}' }] },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }),
    );

    const client = createChatPlaceClient({ apiToken: 'cpk_test', logger: makeLogger() });
    const page = await client.listChats();
    expect(page.items).toEqual([]);
    expect(sessionStep).toBe(2);

    await expect(client.sendTextMessage('chat-1', 'привет')).rejects.toThrow(ChatPlaceApiError);
  });
});

describe('ChatPlaceInstagramAdapter', () => {
  function makeMockClient(over: Partial<ChatPlaceClient> = {}): ChatPlaceClient {
    return {
      listBots: vi.fn().mockResolvedValue([
        { id: 'bot-ig-1', username: '@dom_doktor_tdk', platform: { label: 'instagram' } },
      ]),
      listChats: vi.fn().mockResolvedValue({
        items: [{ id: 'chat-100', clientId: 'cl-100', clientName: 'Алия', typeName: 'closed' }],
        hasNextItems: false,
      }),
      getChat: vi.fn().mockResolvedValue(null),
      getChatMessages: vi.fn().mockResolvedValue([]),
      openChat: vi.fn().mockResolvedValue(undefined),
      sendTextMessage: vi.fn().mockResolvedValue(undefined),
      ...over,
    };
  }

  it('принимает вебхук, находит chatId, читает текст/голос/фото из chats_messages и дедуплицирует', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'chatplace-test-'));
    tempDirs.push(dir);

    const mockClient = makeMockClient({
      getChatMessages: vi.fn().mockResolvedValue([
        {
          id: 'm-voice',
          side: 'client',
          message: null,
          createdAt: Math.floor(Date.now() / 1000),
          mediaFiles: [{ type: 3, typeName: 'audio', url: 'https://cdn.example.com/v1.m4a' }],
        },
        {
          id: 'm-text',
          side: 'client',
          message: 'Сколько стоит тонометр?',
          createdAt: Math.floor(Date.now() / 1000) - 5,
        },
      ]),
    });

    const adapter = createChatPlaceInstagramAdapter({
      config: makeConfig('chatplace'),
      logger: makeLogger(),
      client: mockClient,
      storePath: path.join(dir, 'subs.json'),
      messageFetchRetryMs: 0,
    });

    const received: IncomingMessage[] = [];
    adapter.onMessage(async (msg) => {
      received.push(msg);
    });
    await adapter.start();

    const inbound = getChatPlaceInboundHandler()!;
    await inbound({ clientId: 'cl-100', username: 'aliya_tdk', fullName: 'Алия К' });
    // Повторный вебхук тех же сообщений должен отсеяться
    await inbound({ clientId: 'cl-100', username: 'aliya_tdk', fullName: 'Алия К' });

    expect(received).toHaveLength(2);
    expect(received[0]).toMatchObject({
      id: 'cp_m-text',
      channel: 'instagram',
      from: 'ig:cl-100',
      kind: 'text',
      text: 'Сколько стоит тонометр?',
    });
    expect(received[1]).toMatchObject({
      id: 'cp_m-voice',
      channel: 'instagram',
      from: 'ig:cl-100',
      kind: 'voice',
      attachment: { url: 'https://cdn.example.com/v1.m4a' },
    });
    expect(adapter.getContactInfo('ig:cl-100')).toEqual({
      name: 'Алия К',
      username: 'aliya_tdk',
    });

    await adapter.stop();
  });

  it('отличает собственный ответ бота от ответа живого оператора и вызывает onManagerMessage', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'chatplace-test-'));
    tempDirs.push(dir);

    const nowSec = Math.floor(Date.now() / 1000);
    const getChatMessages = vi
      .fn()
      // 1-й проход: эхо ответа самого бота
      .mockResolvedValueOnce([
        {
          id: 'm-bot-1',
          side: 'bot',
          message: 'Тонометры от 15 000 до 105 000 ₸.',
          createdAt: nowSec,
        },
      ])
      // 2-й проход: живой оператор ответил вручную в ChatPlace
      .mockResolvedValueOnce([
        {
          id: 'm-op-1',
          side: 'operator',
          message: 'Здравствуйте, я живой консультант, сейчас помогу.',
          createdAt: nowSec + 2,
        },
      ]);

    const mockClient = makeMockClient({ getChatMessages });
    const adapter = createChatPlaceInstagramAdapter({
      config: makeConfig('chatplace'),
      logger: makeLogger(),
      client: mockClient,
      storePath: path.join(dir, 'subs.json'),
      messageFetchRetryMs: 0,
    });

    const managerEvents: Array<{ channel: string; from: string; text: string }> = [];
    adapter.onManagerMessage(async (ev) => {
      managerEvents.push(ev);
    });
    adapter.onMessage(async () => {});
    await adapter.start();

    // Бот отправляет ответ → чат открывается, текст попадает в recentBotSent
    await adapter.sendText('ig:cl-100', 'Тонометры от 15 000 до 105 000 ₸.');
    expect(mockClient.openChat).toHaveBeenCalledWith('chat-100');
    expect(mockClient.sendTextMessage).toHaveBeenCalledWith(
      'chat-100',
      'Тонометры от 15 000 до 105 000 ₸.',
    );

    const inbound = getChatPlaceInboundHandler()!;
    // 1) Приходит эхо собственного ответа бота -> пауза НЕ должна сработать
    await inbound({ clientId: 'cl-100' });
    expect(managerEvents).toHaveLength(0);

    // 2) Приходит ответ оператора -> срабатывает onManagerMessage
    await inbound({ clientId: 'cl-100' });
    expect(managerEvents).toEqual([
      {
        channel: 'instagram',
        from: 'ig:cl-100',
        text: 'Здравствуйте, я живой консультант, сейчас помогу.',
      },
    ]);

    await adapter.stop();
  });

  it('разбивает длинный текст >1000 символов, createInstagramAdapter выбирает ChatPlace, а CompositeChannelAdapter корректно сообщает supportsVoice=false', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'chatplace-test-'));
    tempDirs.push(dir);

    const mockClient = makeMockClient({
      listChats: vi.fn().mockResolvedValue({
        items: [{ id: 'chat-200', clientId: 'cl-200', typeName: 'open' }],
        hasNextItems: false,
      }),
    });

    const adapter = createChatPlaceInstagramAdapter({
      config: makeConfig('chatplace'),
      logger: makeLogger(),
      client: mockClient,
      storePath: path.join(dir, 'subs.json'),
      messageFetchRetryMs: 0,
    });

    const longText = `${'А'.repeat(900)}. ${'Б'.repeat(300)}.`;
    await adapter.sendText('ig:cl-200', longText);
    expect(mockClient.openChat).not.toHaveBeenCalled(); // чат уже open
    expect(mockClient.sendTextMessage).toHaveBeenCalledTimes(2);

    const composite = createCompositeAdapter({
      baileys: {
        onMessage: vi.fn(),
        start: vi.fn(),
        stop: vi.fn(),
        sendText: vi.fn(),
        sendVoice: vi.fn(),
        downloadMedia: vi.fn(),
      },
      instagram: adapter,
      logger: makeLogger(),
    }) as unknown as { supportsVoice?: (to: string) => boolean };

    expect(composite.supportsVoice?.('77011234567@s.whatsapp.net')).toBe(true);
    expect(composite.supportsVoice?.('ig:cl-200')).toBe(false);

    const switched = createInstagramAdapter({
      config: makeConfig('chatplace'),
      logger: makeLogger(),
    });
    await switched.start();
    expect(getChatPlaceInboundHandler()).toBeTruthy();
    await switched.stop();
  });
});
