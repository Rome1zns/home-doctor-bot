// OWNER: PROMPT 5 — тесты ConversationService. Замокан Supabase (in-memory fake).
// Проверяют get-or-create, fail-safe bot_enabled, sparse updateClient, события воронки, ошибки БД.

import { beforeEach, describe, expect, it } from 'vitest';
import { createLogger } from '../../config/logger.js';
import { createConversationService } from '../conversation.js';
import { createFakeSupabase, type Tables } from './fakeSupabase.js';

const CHANNEL = 'baileys' as const;
const USER = '77010000001';
const CLIENT_ID = 'c-1';
const CONV_ID = 'cv-1';

function setup(seed: Tables = {}) {
  const fake = createFakeSupabase(seed);
  const service = createConversationService({
    db: fake.client,
    logger: createLogger({ sink: () => {} }),
  });
  return { service, fake, tables: fake.tables };
}

function seededClientAndConversation(): Tables {
  return {
    clients: [
      {
        id: CLIENT_ID,
        channel: CHANNEL,
        channel_user_id: USER,
        name: 'Айгерим',
        phone: '+77010000001',
        city: null,
        created_at: '2026-01-01T00:00:00.000Z',
      },
    ],
    conversations: [
      {
        id: CONV_ID,
        client_id: CLIENT_ID,
        channel: CHANNEL,
        status: 'open',
        bot_enabled: true,
        created_at: '2026-01-01T00:00:00.000Z',
        last_message_at: '2026-01-01T00:00:00.000Z',
      },
    ],
  };
}

beforeEach(() => {});

describe('ConversationService.resolve', () => {
  it('новый отправитель: создаёт клиента и диалог (bot_enabled=true, open) + событие conversation_started', async () => {
    const { service, tables } = setup();

    const { client, conversation } = await service.resolve({ channel: CHANNEL, channelUserId: USER });

    expect(client.channelUserId).toBe(USER);
    expect(conversation.botEnabled).toBe(true);
    expect(conversation.status).toBe('open');
    expect(tables['clients']).toHaveLength(1);
    expect(tables['conversations']).toHaveLength(1);
    expect(tables['events']?.some((e) => e['type'] === 'conversation_started')).toBe(true);
  });

  it('вернувшийся отправитель: переиспользует клиента/диалог, сохраняет имя, без conversation_started', async () => {
    const { service, tables } = setup(seededClientAndConversation());

    const { client, conversation } = await service.resolve({ channel: CHANNEL, channelUserId: USER });

    expect(client.name).toBe('Айгерим'); // upsert не затёр имя
    expect(conversation.id).toBe(CONV_ID);
    expect(tables['clients']).toHaveLength(1);
    expect(tables['conversations']).toHaveLength(1);
    expect(tables['events'] ?? []).toHaveLength(0);
  });
});

describe('ConversationService.getClientByConversation', () => {
  it('возвращает клиента диалога (канал + channelUserId для доставки)', async () => {
    const { service } = setup(seededClientAndConversation());

    const client = await service.getClientByConversation(CONV_ID);

    expect(client?.id).toBe(CLIENT_ID);
    expect(client?.channel).toBe(CHANNEL);
    expect(client?.channelUserId).toBe(USER);
  });

  it('неизвестный диалог → null', async () => {
    const { service } = setup(seededClientAndConversation());
    expect(await service.getClientByConversation('missing')).toBeNull();
  });
});

describe('ConversationService.isBotEnabled', () => {
  it('возвращает сохранённый флаг', async () => {
    const { service } = setup(seededClientAndConversation());
    expect(await service.isBotEnabled(CONV_ID)).toBe(true);
  });

  it('неизвестный диалог → false (бот молчит, не рискуем двойным ответом)', async () => {
    const { service } = setup();
    expect(await service.isBotEnabled('missing')).toBe(false);
  });
});

describe('ConversationService.setBotEnabled', () => {
  it('обновляет флаг и пишет событие bot_disabled', async () => {
    const { service, tables } = setup(seededClientAndConversation());

    await service.setBotEnabled(CONV_ID, false);

    expect(tables['conversations']?.[0]?.['bot_enabled']).toBe(false);
    expect(tables['events']?.some((e) => e['type'] === 'bot_disabled')).toBe(true);
  });

  it('выключение очищает метку автовключения (ручное решение отменяет автотаймер)', async () => {
    const seed = seededClientAndConversation();
    (seed.conversations ?? [])[0]!['bot_reactivate_at'] = '2026-07-03T10:00:00.000Z';
    const { service, tables } = setup(seed);

    await service.setBotEnabled(CONV_ID, false);

    expect(tables['conversations']?.[0]?.['bot_reactivate_at']).toBeNull();
  });

  it('включение закрывает активную эскалацию диалога (следующая передача снова уведомит)', async () => {
    const seed = seededClientAndConversation();
    (seed.conversations ?? [])[0]!['bot_enabled'] = false;
    seed.escalations = [
      { id: 'e-1', conversation_id: CONV_ID, reason: 'manual', manager_notified_at: '2026-07-01T00:00:00.000Z', resolved_at: null, created_at: '2026-07-01T00:00:00.000Z' },
      { id: 'e-2', conversation_id: 'other', reason: 'manual', manager_notified_at: null, resolved_at: null, created_at: '2026-07-01T00:00:00.000Z' },
    ];
    const { service, tables } = setup(seed);

    await service.setBotEnabled(CONV_ID, true);

    expect(tables['conversations']?.[0]?.['bot_enabled']).toBe(true);
    expect(tables['conversations']?.[0]?.['bot_reactivate_at']).toBeNull();
    expect(tables['escalations']?.[0]?.['resolved_at']).not.toBeNull(); // активная закрыта
    expect(tables['escalations']?.[1]?.['resolved_at']).toBeNull(); // чужой диалог не тронут
    expect(tables['events']?.some((e) => e['type'] === 'bot_enabled')).toBe(true);
  });
});

describe('ConversationService.setAllBotEnabled', () => {
  it('массово выключает бота во всех диалогах и возвращает число затронутых', async () => {
    const seed = seededClientAndConversation();
    seed.conversations = [
      ...(seed.conversations ?? []),
      {
        id: 'cv-2',
        client_id: CLIENT_ID,
        channel: CHANNEL,
        status: 'open',
        bot_enabled: true,
        created_at: '2026-02-01T00:00:00.000Z',
        last_message_at: '2026-02-01T00:00:00.000Z',
      },
    ];
    const { service, tables } = setup(seed);

    const updated = await service.setAllBotEnabled(false);

    expect(updated).toBe(2);
    expect(tables['conversations']?.every((c) => c['bot_enabled'] === false)).toBe(true);
  });

  it('массово включает бота во всех диалогах', async () => {
    const seed = seededClientAndConversation();
    seed.conversations![0]!['bot_enabled'] = false;
    const { service, tables } = setup(seed);

    const updated = await service.setAllBotEnabled(true);

    expect(updated).toBe(1);
    expect(tables['conversations']?.[0]?.['bot_enabled']).toBe(true);
  });
});

describe('ConversationService.touch', () => {
  it('обновляет last_message_at на свежее ISO-время', async () => {
    const { service, tables } = setup(seededClientAndConversation());
    const before = tables['conversations']?.[0]?.['last_message_at'];

    await service.touch(CONV_ID);

    const after = tables['conversations']?.[0]?.['last_message_at'];
    expect(after).not.toBe(before);
    expect(typeof after).toBe('string');
    expect(Number.isNaN(Date.parse(after as string))).toBe(false);
  });
});

describe('ConversationService.updateClient', () => {
  it('патчит только переданные поля, не затирая остальные', async () => {
    const { service, tables } = setup(seededClientAndConversation());

    const updated = await service.updateClient(CLIENT_ID, { city: 'Алматы' });

    expect(updated.city).toBe('Алматы');
    expect(updated.name).toBe('Айгерим'); // не затёрто
    expect(updated.phone).toBe('+77010000001');
    expect(tables['clients']?.[0]?.['city']).toBe('Алматы');
  });

  it('пустой патч → no-op, возвращает текущего клиента', async () => {
    const { service } = setup(seededClientAndConversation());
    const current = await service.updateClient(CLIENT_ID, {});
    expect(current.name).toBe('Айгерим');
  });
});

describe('ConversationService.logEvent', () => {
  it('вставляет событие воронки с payload', async () => {
    const { service, tables } = setup(seededClientAndConversation());

    await service.logEvent(CONV_ID, 'message_received', { kind: 'text' });

    const event = tables['events']?.find((e) => e['type'] === 'message_received');
    expect(event).toBeTruthy();
    expect(event?.['payload_json']).toEqual({ kind: 'text' });
  });
});

describe('ConversationService — ошибки БД', () => {
  it('resolve пробрасывает ошибку при сбое запроса', async () => {
    const { service, fake } = setup();
    fake.setErrorMode(true);
    await expect(service.resolve({ channel: CHANNEL, channelUserId: USER })).rejects.toThrow(
      /clients|conversations/,
    );
  });

  it('touch пробрасывает ошибку при сбое обновления', async () => {
    const { service, fake } = setup(seededClientAndConversation());
    fake.setErrorMode(true);
    await expect(service.touch(CONV_ID)).rejects.toThrow(/conversations/);
  });
});
