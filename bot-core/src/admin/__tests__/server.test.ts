// OWNER: PROMPT 2 — интеграционные тесты AdminServer поверх реального node:http (порт + fetch).
// Покрывают: verify-token (GET /webhook), HMAC-подпись (POST /webhook), admin bot-toggle
// fail-closed (без ключа → 401) и успешный путь с ключом.

import { createHmac } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createLogger } from '../../config/logger.js';
import type { AppConfig } from '../../config/env.js';
import type {
  AdminServer,
  ChannelAdapter,
  ConversationService,
  EscalationService,
  MemoryService,
} from '../../domain/index.js';
import { createAdminServer } from '../server.js';
import { coreHttpServer } from '../coreHttpServer.js';
import { setCloudInboundHandler } from '../../channels/cloudWebhookBus.js';
import { setChatPlaceInboundHandler } from '../../channels/chatplaceWebhookBus.js';
import { setUChatInboundHandler } from '../../channels/uchatWebhookBus.js';

const PORT = 38421;
const BASE = `http://127.0.0.1:${PORT}`;
const ADMIN_KEY = 'secret-admin-key';
const VERIFY_TOKEN = 'meta-verify-token';
const APP_SECRET = 'meta-app-secret';
const UCHAT_WEBHOOK_SECRET = 'uchat-webhook-secret';
const CHATPLACE_WEBHOOK_SECRET = 'chatplace-webhook-secret';

// conversation_id — UUID-колонка в БД; роуты валидируют формат до запроса. Валидные UUID для тестов.
const CV_1 = '11111111-1111-4111-8111-111111111111';
const CV_5 = '55555555-5555-4555-8555-555555555555';
const CV_6 = '66666666-6666-4666-8666-666666666666';
const CV_9 = '99999999-9999-4999-8999-999999999999';
const CV_POST = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const CV_NONE = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

const setBotEnabled = vi.fn().mockResolvedValue(undefined);
const setAllBotEnabled = vi.fn().mockResolvedValue(7);
const escalationResolve = vi.fn().mockResolvedValue(undefined);
const setStatus = vi.fn().mockResolvedValue(undefined);
const touch = vi.fn().mockResolvedValue(undefined);
const getById = vi.fn();
const logEvent = vi.fn().mockResolvedValue(undefined);
const getClientByConversation = vi.fn();
const channelSendText = vi.fn().mockResolvedValue(undefined);
const memoryAppend = vi.fn().mockResolvedValue({ id: 'msg-1' });

function makeConfig(): AppConfig {
  return {
    port: PORT,
    channel: 'whatsapp_cloud',
    appEnv: 'test',
    admin: { apiKey: ADMIN_KEY },
    whatsappCloud: {
      metaVerifyToken: VERIFY_TOKEN,
      metaAppSecret: APP_SECRET,
      token: null,
      phoneNumberId: null,
    },
    instagram: {
      enabled: true,
      provider: 'uchat',
      apiToken: null,
      channelId: null,
      webhookSecret: null,
      pollIntervalMs: 0,
      uchat: {
        apiToken: 'uchat-token',
        baseUrl: 'https://www.uchat.com.au/api',
        webhookSecret: UCHAT_WEBHOOK_SECRET,
      },
      chatplace: {
        apiToken: 'chatplace-token',
        mcpUrl: 'https://mcp.chatplace.io/mcp',
        botId: 'bot-1',
        webhookSecret: CHATPLACE_WEBHOOK_SECRET,
      },
    },
  } as unknown as AppConfig;
}

let admin: AdminServer;

function makeConversation(id: string, botEnabled: boolean) {
  return {
    id,
    clientId: 'cl-1',
    channel: 'whatsapp_cloud',
    status: 'open',
    botEnabled,
    createdAt: '2026-01-01T00:00:00.000Z',
    lastMessageAt: '2026-01-01T00:00:00.000Z',
  };
}

beforeAll(async () => {
  const conversations = {
    resolve: vi.fn(),
    getById,
    getClientByConversation,
    isBotEnabled: vi.fn(),
    setBotEnabled,
    setAllBotEnabled,
    setStatus,
    touch,
    updateClient: vi.fn(),
    logEvent,
  } as unknown as ConversationService;
  const escalation = { escalate: vi.fn(), resolve: escalationResolve } as unknown as EscalationService;
  const channel = {
    onMessage: vi.fn(),
    start: vi.fn(),
    stop: vi.fn(),
    sendText: channelSendText,
    downloadMedia: vi.fn(),
  } as unknown as ChannelAdapter;
  const memory = {
    loadContext: vi.fn(),
    append: memoryAppend,
    recall: vi.fn(),
  } as unknown as MemoryService;
  admin = createAdminServer({
    config: makeConfig(),
    conversations,
    escalation,
    channel,
    memory,
    logger: createLogger({ sink: () => {} }),
  });
  await admin.start();
});

beforeEach(() => {
  vi.clearAllMocks();
  getById.mockImplementation(async (id: string) => makeConversation(id, true));
});

afterAll(async () => {
  await admin.stop();
});

describe('AdminServer — HTTP', () => {
  it('GET /health → 200', async () => {
    const res = await fetch(`${BASE}/health`);
    expect(res.status).toBe(200);
  });

  it('GET /webhook с верным verify_token → 200 + challenge', async () => {
    const res = await fetch(
      `${BASE}/webhook?hub.mode=subscribe&hub.verify_token=${VERIFY_TOKEN}&hub.challenge=42`,
    );
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('42');
  });

  it('GET /webhook с неверным verify_token → 403', async () => {
    const res = await fetch(
      `${BASE}/webhook?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=42`,
    );
    expect(res.status).toBe(403);
  });

  it('GET /admin/.../bot без ключа → 401, getById не вызван (fail-closed)', async () => {
    const res = await fetch(`${BASE}/admin/conversations/${CV_1}/bot`);
    expect(res.status).toBe(401);
    expect(getById).not.toHaveBeenCalled();
  });

  it('GET /admin/.../bot с верным ключом → 200 + текущее состояние', async () => {
    getById.mockResolvedValueOnce(makeConversation(CV_1, false));
    const res = await fetch(`${BASE}/admin/conversations/${CV_1}/bot`, {
      headers: { 'x-admin-key': ADMIN_KEY },
    });
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({
      ok: true,
      conversationId: CV_1,
      enabled: false,
    });
  });

  it('GET /admin/.../bot с невалидным UUID → 400, getById не вызван', async () => {
    const res = await fetch(`${BASE}/admin/conversations/not-a-uuid/bot`, {
      headers: { 'x-admin-key': ADMIN_KEY },
    });
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toMatchObject({ error: 'invalid_conversation_id' });
    expect(getById).not.toHaveBeenCalled();
  });

  it('PATCH /admin/.../bot без ключа → 401, setBotEnabled не вызван (fail-closed)', async () => {
    const res = await fetch(`${BASE}/admin/conversations/${CV_1}/bot`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    });
    expect(res.status).toBe(401);
    expect(setBotEnabled).not.toHaveBeenCalled();
  });

  it('PATCH /admin/.../bot с невалидным UUID → 400, setBotEnabled не вызван', async () => {
    const res = await fetch(`${BASE}/admin/conversations/not-a-uuid/bot`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', 'x-admin-key': ADMIN_KEY },
      body: JSON.stringify({ enabled: false }),
    });
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toMatchObject({ error: 'invalid_conversation_id' });
    expect(setBotEnabled).not.toHaveBeenCalled();
  });

  it('PATCH /admin/.../bot с верным ключом → 200, UPDATE флага + аудит old→new', async () => {
    const res = await fetch(`${BASE}/admin/conversations/${CV_1}/bot`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', 'x-admin-key': ADMIN_KEY },
      body: JSON.stringify({ enabled: false, managerId: 'manager@example.com' }),
    });
    expect(res.status).toBe(200);
    expect(setBotEnabled).toHaveBeenCalledWith(CV_1, false);
    expect(escalationResolve).not.toHaveBeenCalled();
    expect(logEvent).toHaveBeenCalledWith(
      CV_1,
      'bot_disabled',
      expect.objectContaining({
        source: 'admin_api',
        managerId: 'manager@example.com',
        oldEnabled: true,
        newEnabled: false,
      }),
    );
    await expect(res.json()).resolves.toMatchObject({
      ok: true,
      conversationId: CV_1,
      enabled: false,
      oldEnabled: true,
      auditRecorded: true,
    });
  });

  it('PATCH /admin/.../bot с невалидным enabled → 400', async () => {
    const res = await fetch(`${BASE}/admin/conversations/${CV_1}/bot`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', 'x-admin-key': ADMIN_KEY },
      body: JSON.stringify({ enabled: 'false' }),
    });
    expect(res.status).toBe(400);
    expect(setBotEnabled).not.toHaveBeenCalled();
  });

  it('POST /admin/.../bot оставлен как совместимый алиас PATCH', async () => {
    getById.mockResolvedValueOnce(makeConversation(CV_POST, false));
    const res = await fetch(`${BASE}/admin/conversations/${CV_POST}/bot`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-admin-key': ADMIN_KEY },
      body: JSON.stringify({ enabled: true, managerId: 'legacy@example.com' }),
    });
    expect(res.status).toBe(200);
    expect(setBotEnabled).toHaveBeenCalledWith(CV_POST, true);
    expect(logEvent).toHaveBeenCalledWith(
      CV_POST,
      'bot_enabled',
      expect.objectContaining({
        managerId: 'legacy@example.com',
        oldEnabled: false,
        newEnabled: true,
      }),
    );
  });

  it('PATCH /admin/bot/all без ключа → 401, setAllBotEnabled не вызван (fail-closed)', async () => {
    const res = await fetch(`${BASE}/admin/bot/all`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    });
    expect(res.status).toBe(401);
    expect(setAllBotEnabled).not.toHaveBeenCalled();
  });

  it('PATCH /admin/bot/all с невалидным enabled → 400', async () => {
    const res = await fetch(`${BASE}/admin/bot/all`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', 'x-admin-key': ADMIN_KEY },
      body: JSON.stringify({ enabled: 'nope' }),
    });
    expect(res.status).toBe(400);
    expect(setAllBotEnabled).not.toHaveBeenCalled();
  });

  it('PATCH /admin/bot/all с верным ключом → 200, массовое выключение + число затронутых', async () => {
    const res = await fetch(`${BASE}/admin/bot/all`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', 'x-admin-key': ADMIN_KEY },
      body: JSON.stringify({ enabled: false, managerId: 'manager@example.com' }),
    });
    expect(res.status).toBe(200);
    expect(setAllBotEnabled).toHaveBeenCalledWith(false);
    await expect(res.json()).resolves.toMatchObject({ ok: true, enabled: false, updated: 7 });
  });

  it('POST /admin/bot/all — совместимый алиас PATCH (включить всех)', async () => {
    const res = await fetch(`${BASE}/admin/bot/all`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-admin-key': ADMIN_KEY },
      body: JSON.stringify({ enabled: true }),
    });
    expect(res.status).toBe(200);
    expect(setAllBotEnabled).toHaveBeenCalledWith(true);
  });

  it('POST /webhook с неверной HMAC-подписью → 403', async () => {
    const res = await fetch(`${BASE}/webhook`, {
      method: 'POST',
      headers: { 'x-hub-signature-256': 'sha256=deadbeef' },
      body: '{}',
    });
    expect(res.status).toBe(403);
  });

  it('POST /webhook с верной HMAC-подписью → 200', async () => {
    const body = JSON.stringify({ entry: [] });
    const signature = `sha256=${createHmac('sha256', APP_SECRET).update(body).digest('hex')}`;
    const res = await fetch(`${BASE}/webhook`, {
      method: 'POST',
      headers: { 'x-hub-signature-256': signature, 'content-type': 'application/json' },
      body,
    });
    expect(res.status).toBe(200);
  });
});

describe('AdminServer — /close и /reply (CRM)', () => {
  const client = {
    id: 'cl-1',
    channel: 'whatsapp_cloud' as const,
    channelUserId: '7700@s.whatsapp.net',
    name: null,
    phone: null,
    city: null,
    createdAt: '2026-01-01T00:00:00.000Z',
  };

  it('POST /close без ключа → 401 (fail-closed)', async () => {
    const res = await fetch(`${BASE}/admin/conversations/${CV_1}/close`, { method: 'POST' });
    expect(res.status).toBe(401);
    expect(setStatus).not.toHaveBeenCalled();
  });

  it('POST /close с невалидным UUID → 400, setStatus не вызван', async () => {
    const res = await fetch(`${BASE}/admin/conversations/not-a-uuid/close`, {
      method: 'POST',
      headers: { 'x-admin-key': ADMIN_KEY },
    });
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toMatchObject({ error: 'invalid_conversation_id' });
    expect(setStatus).not.toHaveBeenCalled();
  });

  it('POST /close с ключом → 200, setStatus(closed) + resolve', async () => {
    const res = await fetch(`${BASE}/admin/conversations/${CV_9}/close`, {
      method: 'POST',
      headers: { 'x-admin-key': ADMIN_KEY },
    });
    expect(res.status).toBe(200);
    expect(setStatus).toHaveBeenCalledWith(CV_9, 'closed');
    expect(escalationResolve).toHaveBeenCalledWith(CV_9);
  });

  it('POST /reply без ключа → 401, доставки нет', async () => {
    const res = await fetch(`${BASE}/admin/conversations/${CV_1}/reply`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'привет' }),
    });
    expect(res.status).toBe(401);
    expect(channelSendText).not.toHaveBeenCalled();
  });

  it('POST /reply с невалидным UUID → 400, доставки нет', async () => {
    const res = await fetch(`${BASE}/admin/conversations/not-a-uuid/reply`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-admin-key': ADMIN_KEY },
      body: JSON.stringify({ text: 'привет' }),
    });
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toMatchObject({ error: 'invalid_conversation_id' });
    expect(channelSendText).not.toHaveBeenCalled();
  });

  it('POST /reply с пустым текстом → 400', async () => {
    const res = await fetch(`${BASE}/admin/conversations/${CV_1}/reply`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-admin-key': ADMIN_KEY },
      body: JSON.stringify({ text: '   ' }),
    });
    expect(res.status).toBe(400);
    expect(channelSendText).not.toHaveBeenCalled();
  });

  it('POST /reply на неизвестный диалог → 404', async () => {
    getClientByConversation.mockResolvedValueOnce(null);
    const res = await fetch(`${BASE}/admin/conversations/${CV_NONE}/reply`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-admin-key': ADMIN_KEY },
      body: JSON.stringify({ text: 'привет' }),
    });
    expect(res.status).toBe(404);
    expect(channelSendText).not.toHaveBeenCalled();
  });

  it('POST /reply успешно → 200: доставка по JID + запись sender=manager (trim) + touch', async () => {
    getClientByConversation.mockResolvedValueOnce(client);
    const res = await fetch(`${BASE}/admin/conversations/${CV_5}/reply`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-admin-key': ADMIN_KEY },
      body: JSON.stringify({ text: '  здравствуйте  ' }),
    });
    expect(res.status).toBe(200);
    expect(channelSendText).toHaveBeenCalledWith('7700@s.whatsapp.net', 'здравствуйте');
    expect(memoryAppend).toHaveBeenCalledWith(CV_5, {
      sender: 'manager',
      kind: 'text',
      text: 'здравствуйте',
    });
    expect(touch).toHaveBeenCalledWith(CV_5);
  });

  it('POST /reply: сбой доставки → 500, запись НЕ делается', async () => {
    getClientByConversation.mockResolvedValueOnce(client);
    channelSendText.mockRejectedValueOnce(new Error('socket down'));
    memoryAppend.mockClear();
    const res = await fetch(`${BASE}/admin/conversations/${CV_6}/reply`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-admin-key': ADMIN_KEY },
      body: JSON.stringify({ text: 'тест' }),
    });
    expect(res.status).toBe(500);
    expect(memoryAppend).not.toHaveBeenCalled();
  });
});

describe('AdminServer — POST /webhooks/uchat', () => {
  it('без секрета X-Webhook-Secret → 403', async () => {
    const res = await fetch(`${BASE}/webhooks/uchat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ user_ns: 'f1u1', last_input_text: 'hi' }),
    });
    expect(res.status).toBe(403);
  });

  it('невалидный JSON при валидном секрете → 400', async () => {
    const res = await fetch(`${BASE}/webhooks/uchat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-webhook-secret': UCHAT_WEBHOOK_SECRET },
      body: '{bad',
    });
    expect(res.status).toBe(400);
  });

  it('валидный секрет + JSON → 200 и вызов UChat inbound handler', async () => {
    const received: unknown[] = [];
    setUChatInboundHandler((payload) => {
      received.push(payload);
    });
    const res = await fetch(`${BASE}/webhooks/uchat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-webhook-secret': UCHAT_WEBHOOK_SECRET },
      body: JSON.stringify({ user_ns: 'f1u2', last_input_text: 'Здравствуйте' }),
    });
    expect(res.status).toBe(200);
    await new Promise((r) => setTimeout(r, 20));
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({ user_ns: 'f1u2', last_input_text: 'Здравствуйте' });
    setUChatInboundHandler(null);
  });
});

describe('AdminServer — POST /webhook/instagram/chatplace', () => {
  it('без секрета X-Webhook-Secret или с неверным секретом → 401 (не перехватывается /webhook/instagram/:token)', async () => {
    const resNoSecret = await fetch(`${BASE}/webhook/instagram/chatplace`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ clientId: 'cp-1' }),
    });
    expect(resNoSecret.status).toBe(401);

    const resWrongSecret = await fetch(`${BASE}/webhook/instagram/chatplace`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-webhook-secret': 'wrong-secret' },
      body: JSON.stringify({ clientId: 'cp-1' }),
    });
    expect(resWrongSecret.status).toBe(401);
  });

  it('невалидный JSON при валидном секрете → 400', async () => {
    const res = await fetch(`${BASE}/webhook/instagram/chatplace`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-webhook-secret': CHATPLACE_WEBHOOK_SECRET,
      },
      body: '{bad',
    });
    expect(res.status).toBe(400);
  });

  it('валидный секрет в заголовке и в пути /:token → 200 и вызов ChatPlace inbound handler', async () => {
    const received: unknown[] = [];
    setChatPlaceInboundHandler((payload) => {
      received.push(payload);
    });

    const resHeader = await fetch(`${BASE}/webhook/instagram/chatplace`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-webhook-secret': CHATPLACE_WEBHOOK_SECRET,
      },
      body: JSON.stringify({ clientId: 'cp-2', username: 'test_user' }),
    });
    expect(resHeader.status).toBe(200);

    const resPath = await fetch(
      `${BASE}/webhook/instagram/chatplace/${CHATPLACE_WEBHOOK_SECRET}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ clientId: 'cp-3', fullName: 'Алия' }),
      },
    );
    expect(resPath.status).toBe(200);

    const resForm = await fetch(
      `${BASE}/webhook/instagram/chatplace/${CHATPLACE_WEBHOOK_SECRET}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: 'clientId=cp-4&username=form_user',
      },
    );
    expect(resForm.status).toBe(200);

    await new Promise((r) => setTimeout(r, 20));
    expect(received).toHaveLength(3);
    expect(received[0]).toMatchObject({ clientId: 'cp-2', username: 'test_user' });
    expect(received[1]).toMatchObject({ clientId: 'cp-3', fullName: 'Алия' });
    expect(received[2]).toMatchObject({ clientId: 'cp-4', username: 'form_user' });
    setChatPlaceInboundHandler(null);
  });
});

// ВАЖНО: этот блок останавливает общий синглтон-сервер — держим его ПОСЛЕДНИМ в файле
// (глобальный afterAll повторно вызовет admin.stop() → no-op на уже закрытом сервере).
describe('AdminServer — graceful drain inbound при stop()', () => {
  it('stop() дожидается незавершённой inbound-обработки вебхука (ack уже отдан 200)', async () => {
    // Отложенный inbound-обработчик: завершится только когда тест дёрнет resolveInbound.
    let resolveInbound!: () => void;
    let inboundDone = false;
    const inboundPromise = new Promise<void>((r) => {
      resolveInbound = r;
    });
    setCloudInboundHandler(async () => {
      await inboundPromise;
      inboundDone = true;
    });

    const body = JSON.stringify({ entry: [{ changes: [{ value: { messages: [] } }] }] });
    const signature = `sha256=${createHmac('sha256', APP_SECRET).update(body).digest('hex')}`;
    const res = await fetch(`${BASE}/webhook`, {
      method: 'POST',
      headers: { 'x-hub-signature-256': signature, 'content-type': 'application/json' },
      body,
    });
    expect(res.status).toBe(200); // быстрый ack отдан немедленно
    expect(inboundDone).toBe(false); // обработка ещё висит

    // stop() стартуем, затем отпускаем inbound: stop обязан дождаться его перед завершением.
    const stopping = admin.stop();
    resolveInbound();
    await stopping;
    expect(inboundDone).toBe(true); // дренаж дождался фоновой задачи
    expect(coreHttpServer.isListening()).toBe(false);
    setCloudInboundHandler(null);
  });
});
