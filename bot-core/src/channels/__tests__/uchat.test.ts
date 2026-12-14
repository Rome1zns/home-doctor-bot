import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AppConfig } from '../../config/env.js';
import { createLogger } from '../../config/logger.js';
import type { IncomingMessage } from '../../domain/index.js';
import { createInstagramAdapter } from '../instagram.js';
import { createUChatInstagramAdapter } from '../uchat.js';
import { createUChatClient, UChatApiError, type UChatClient } from '../uchatClient.js';
import { getUChatInboundHandler } from '../uchatWebhookBus.js';

function makeConfig(provider: 'respond' | 'uchat' = 'uchat'): AppConfig {
  return {
    appEnv: 'test',
    port: 3000,
    channel: 'baileys',
    instagram: {
      enabled: true,
      provider,
      apiToken: null,
      channelId: null,
      webhookSecret: null,
      pollIntervalMs: 0,
      uchat: {
        apiToken: 'uchat-test-token',
        baseUrl: 'https://www.uchat.com.au/api',
        webhookSecret: 'uchat-secret',
      },
    },
  } as unknown as AppConfig;
}

describe('UChatClient', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('sendText отправляет POST /subscriber/send-content с send_as_agent=0 (от имени бота)', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ status: 'ok' }), { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const client = createUChatClient({
      apiToken: 'tok-123',
      logger: createLogger({ sink: () => {} }),
    });
    await client.sendText('f321u999', 'Привет!');

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('https://www.uchat.com.au/api/subscriber/send-content');
    expect(init?.method).toBe('POST');
    expect((init?.headers as Record<string, string>)['Authorization']).toBe('Bearer tok-123');
    expect(JSON.parse(String(init?.body))).toEqual({
      user_ns: 'f321u999',
      send_as_agent: 0,
      data: {
        version: 'v1',
        content: { messages: [{ type: 'text', text: 'Привет!' }] },
      },
    });
  });

  it('sendContent отправляет POST /subscriber/send-content с версией v1 и send_as_agent=0', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ status: 'ok' }), { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const client = createUChatClient({
      apiToken: 'tok-123',
      logger: createLogger({ sink: () => {} }),
    });
    await client.sendContent('f321u999', {
      version: 'v1',
      content: { messages: [{ type: 'audio', url: 'https://example.com/v.m4a' }] },
    });

    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('https://www.uchat.com.au/api/subscriber/send-content');
    expect(JSON.parse(String(init?.body))).toEqual({
      user_ns: 'f321u999',
      send_as_agent: 0,
      data: {
        version: 'v1',
        content: { messages: [{ type: 'audio', url: 'https://example.com/v.m4a' }] },
      },
    });
  });

  it('бросает UChatApiError на 401 без ретраев', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('Unauthorized', { status: 401 }));
    vi.stubGlobal('fetch', fetchMock);

    const client = createUChatClient({
      apiToken: 'bad',
      logger: createLogger({ sink: () => {} }),
    });
    await expect(client.getMe()).rejects.toThrow(UChatApiError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('UChatInstagramAdapter', () => {
  const tmpDirs: string[] = [];

  afterEach(() => {
    for (const dir of tmpDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeMockClient(): UChatClient {
    return {
      getMe: vi.fn().mockResolvedValue({ id: 1, name: 'Test', email: 't@example.com' }),
      getSubscriberByUserNs: vi.fn().mockResolvedValue(null),
      getSubscriberByUserId: vi.fn().mockResolvedValue(null),
      sendText: vi.fn().mockResolvedValue(undefined),
      sendContent: vi.fn().mockResolvedValue(undefined),
      pauseBot: vi.fn().mockResolvedValue(undefined),
      resumeBot: vi.fn().mockResolvedValue(undefined),
      addTagByName: vi.fn().mockResolvedValue(undefined),
    };
  }

  it('нормализует текстовый вебхук, сохраняет user_ns ↔ user_id и getContactInfo', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'uchat-test-'));
    tmpDirs.push(dir);
    const client = makeMockClient();
    const adapter = createUChatInstagramAdapter({
      config: makeConfig('uchat'),
      logger: createLogger({ sink: () => {} }),
      client,
      storePath: path.join(dir, 'subs.json'),
    });

    const received: IncomingMessage[] = [];
    adapter.onMessage(async (m) => {
      received.push(m);
    });
    await adapter.start();

    const inbound = getUChatInboundHandler();
    expect(inbound).toBeTruthy();

    await inbound!({
      channel: 'instagram',
      user_ns: 'f321943u777',
      user_id: '1784140000123',
      first_name: 'Айгуль',
      last_name: 'Серикова',
      username: 'aigul_s',
      last_input_text: 'Сколько стоит тонометр Omron?',
      message_id: 'mid-100',
      timestamp: 1796120000,
    });

    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({
      id: 'uch_mid-100',
      channel: 'instagram',
      from: 'ig:f321943u777',
      kind: 'text',
      text: 'Сколько стоит тонометр Omron?',
      timestamp: 1796120000_000,
    });

    expect(adapter.getContactInfo('ig:f321943u777')).toEqual({
      name: 'Айгуль Серикова',
      username: 'aigul_s',
    });

    // Дедуп по message_id
    await inbound!({
      channel: 'instagram',
      user_ns: 'f321943u777',
      last_input_text: 'Сколько стоит тонометр Omron?',
      message_id: 'mid-100',
    });
    expect(received).toHaveLength(1);

    // Отправка по ig:user_id резолвится в закэшированный user_ns!
    await adapter.sendText('ig:1784140000123', 'Цена 25 000 тг');
    expect(client.sendText).toHaveBeenCalledWith('f321943u777', 'Цена 25 000 тг');

    await adapter.stop();
  });

  it('отфильтровывает эхо, паузу в UChat и не-Instagram каналы', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'uchat-test-'));
    tmpDirs.push(dir);
    const adapter = createUChatInstagramAdapter({
      config: makeConfig('uchat'),
      logger: createLogger({ sink: () => {} }),
      client: makeMockClient(),
      storePath: path.join(dir, 'subs.json'),
    });

    const received: IncomingMessage[] = [];
    adapter.onMessage(async (m) => {
      received.push(m);
    });
    await adapter.start();
    const inbound = getUChatInboundHandler()!;

    await inbound({ channel: 'whatsapp', user_ns: 'f1u1', last_input_text: 'wrong' });
    await inbound({ channel: 'instagram', user_ns: 'f1u1', traffic: 'outgoing', last_input_text: 'echo' });
    await inbound({ channel: 'instagram', user_ns: 'f1u1', from_me: true, last_input_text: 'echo2' });
    await inbound({ channel: 'instagram', user_ns: 'f1u1', is_paused: true, last_input_text: 'paused' });

    expect(received).toHaveLength(0);
    await adapter.stop();
  });

  it('режет длинный ответ на чанки до 1000 символов', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'uchat-test-'));
    tmpDirs.push(dir);
    const client = makeMockClient();
    const adapter = createUChatInstagramAdapter({
      config: makeConfig('uchat'),
      logger: createLogger({ sink: () => {} }),
      client,
      storePath: path.join(dir, 'subs.json'),
    });

    await adapter.sendText('ig:f321u555', 'A'.repeat(1500));
    expect(client.sendText).toHaveBeenCalledTimes(2);
  });

  it('извлекает mid и аудио-вложение из UChat {{last_message}} объекта/JSON-строки', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'uchat-test-'));
    tmpDirs.push(dir);
    const adapter = createUChatInstagramAdapter({
      config: makeConfig('uchat'),
      logger: createLogger({ sink: () => {} }),
      client: makeMockClient(),
      storePath: path.join(dir, 'subs.json'),
    });

    const received: IncomingMessage[] = [];
    adapter.onMessage(async (m) => {
      received.push(m);
    });
    await adapter.start();
    const inbound = getUChatInboundHandler()!;

    await inbound({
      channel: 'instagram',
      user_ns: 'f322153u1',
      last_input_text: '',
      message_id: { mid: 'ig_mid_voice_1', type: 'audio', url: 'https://cdn.example.com/voice.mp4' } as unknown as string,
    });

    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({
      id: 'uch_ig_mid_voice_1',
      kind: 'voice',
      attachment: { url: 'https://cdn.example.com/voice.mp4' },
    });
    await adapter.stop();
  });

  it('createInstagramAdapter переключается по config.instagram.provider', () => {
    const uchatAdapter = createInstagramAdapter({
      config: makeConfig('uchat'),
      logger: createLogger({ sink: () => {} }),
    });
    expect(typeof (uchatAdapter as { getContactInfo?: unknown }).getContactInfo).toBe('function');

    const respondAdapter = createInstagramAdapter({
      config: makeConfig('respond'),
      logger: createLogger({ sink: () => {} }),
    });
    expect((respondAdapter as { getContactInfo?: unknown }).getContactInfo).toBeUndefined();
  });
});
