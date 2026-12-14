// OWNER: PROMPT 5 — тесты MemoryService. Замоканы Supabase (in-memory fake) и OpenAI
// (chat/embeddings). Линчпин — регресс «нет цен/остатков в памяти» (CLAUDE.md, линза владения).

import { describe, expect, it, vi } from 'vitest';
import type OpenAI from 'openai';
import type { AppConfig } from '../../config/env.js';
import { createLogger } from '../../config/logger.js';
import type { NewMessage } from '../../domain/index.js';
import { createMemoryService, stripStockPrice } from '../memory.js';
import { createFakeSupabase, type Row, type Tables } from './fakeSupabase.js';

const CONV_ID = 'cv-1';

function makeConfig(): AppConfig {
  return {
    openai: {
      model: 'gpt-5.4-nano',
      embeddingModel: 'text-embedding-3-small',
      whisperModel: 'whisper-1',
    },
  } as unknown as AppConfig;
}

function setup(seed: Tables = {}) {
  const fake = createFakeSupabase({
    conversations: [{ id: CONV_ID, client_id: 'cl-1' }],
    ...seed,
  });
  const chatCreate = vi.fn();
  const embeddingsCreate = vi.fn();
  const openai = {
    chat: { completions: { create: chatCreate } },
    embeddings: { create: embeddingsCreate },
  } as unknown as OpenAI;
  const service = createMemoryService({
    db: fake.client,
    openai,
    config: makeConfig(),
    logger: createLogger({ sink: () => {} }),
  });
  return { service, fake, tables: fake.tables, chatCreate, embeddingsCreate };
}

function msg(id: string, text: string, createdAt: string, sender = 'client'): Row {
  return {
    id,
    conversation_id: CONV_ID,
    sender,
    kind: 'text',
    text,
    transcript: null,
    media_ref: null,
    created_at: createdAt,
  };
}

function manyMessages(n: number): Row[] {
  return Array.from({ length: n }, (_, i) =>
    msg(`m-${i}`, `сообщение ${i}`, `2026-02-01T00:${String(i).padStart(2, '0')}:00.000Z`),
  );
}

const userMsg: NewMessage = { sender: 'client', kind: 'text', text: 'привет' };

describe('MemoryService.append', () => {
  it('сохраняет сообщение и возвращает доменный Message', async () => {
    const { service, tables } = setup();
    const saved = await service.append(CONV_ID, userMsg);
    expect(saved.conversationId).toBe(CONV_ID);
    expect(saved.text).toBe('привет');
    expect(tables['messages']).toHaveLength(1);
  });

  it('ниже порога сворачивания — не зовёт OpenAI', async () => {
    const { service, chatCreate, embeddingsCreate } = setup({ messages: manyMessages(5) });
    await service.append(CONV_ID, userMsg);
    expect(chatCreate).not.toHaveBeenCalled();
    expect(embeddingsCreate).not.toHaveBeenCalled();
  });

  it('сбой сворачивания не теряет сообщение (Message всё равно возвращается)', async () => {
    const { service, chatCreate } = setup({ messages: manyMessages(20) });
    chatCreate.mockRejectedValue(new Error('openai down'));
    const saved = await service.append(CONV_ID, userMsg);
    expect(saved.text).toBe('привет'); // сообщение сохранено, ошибка сводки проглочена
  });

  it('B9: устойчивый сбой свёртки — сообщения сохраняются, без шквала вызовов OpenAI', async () => {
    const { service, tables, chatCreate } = setup({ messages: manyMessages(20) });
    chatCreate.mockRejectedValue(new Error('openai down')); // свёртка падает всегда

    const first = await service.append(CONV_ID, { sender: 'client', kind: 'text', text: 'раз' });
    const second = await service.append(CONV_ID, { sender: 'client', kind: 'text', text: 'два' });

    // (в) сообщения всегда персистятся, даже если свёртка не удалась
    expect(first.text).toBe('раз');
    expect(second.text).toBe('два');
    expect(tables['messages']).toHaveLength(22);
    // (б) circuit-breaker: после первого провала повторный append не дёргает OpenAI снова
    expect(chatCreate).toHaveBeenCalledTimes(1);
  });

  it('in-flight guard: два параллельных append через порог → ОДНА сводка (без дубля чанка)', async () => {
    // Сценарий: append оркестратора и append admin-ответа менеджера пересекают порог
    // одновременно. Без in-flight guard оба прочитали бы одинаковый watermark и вставили бы
    // почти одинаковый чанк с одной границей. Guard → ровно одна свёртка на диалог за раз.
    const seed = Array.from({ length: 20 }, (_, i) =>
      msg(`s-${i}`, `s ${i}`, `2020-01-01T00:${String(i).padStart(2, '0')}:00.000Z`),
    );
    const { service, tables, chatCreate, embeddingsCreate } = setup({ messages: seed });
    chatCreate.mockResolvedValue({ choices: [{ message: { content: 'сводка' } }] });
    embeddingsCreate.mockResolvedValue({ data: [{ embedding: new Array(1536).fill(0.01) }] });

    await Promise.all([
      service.append(CONV_ID, { sender: 'client', kind: 'text', text: 'один' }),
      service.append(CONV_ID, { sender: 'manager', kind: 'text', text: 'два' }),
    ]);

    expect(tables['memory_chunks']).toHaveLength(1); // ровно одна сводка, не две
    expect(chatCreate).toHaveBeenCalledTimes(1); // свёртка выполнена один раз
  });

  it('B8b: сообщение с created_at границы не выпадает — сворачивается целиком (коллизия watermark)', async () => {
    // tail=21 (20 сид + 1 append), fold=9 (s-0..s-8), граница = s-8. Делаем s-9 (первое в окне
    // RECENT_WINDOW) с тем же created_at, что и s-8. Без фикса s-9 выпало бы: .gt('created_at',
    // граница) исключило бы его из хвоста loadContext, а в сводку оно не попало (positional split)
    // → невидимо. Фикс: сворачиваем ВСЕ с created_at границы целиком, поэтому s-9 уходит в сводку.
    const seed = Array.from({ length: 20 }, (_, i) =>
      msg(`s-${i}`, `s ${i}`, `2020-01-01T00:${String(i).padStart(2, '0')}:00.000Z`),
    );
    seed[9] = msg('s-9', 's 9 collision', '2020-01-01T00:08:00.000Z'); // = created_at s-8 (граница)
    const { service, tables, chatCreate, embeddingsCreate } = setup({ messages: seed });
    let foldedTranscript = '';
    chatCreate.mockImplementation((args: { messages: Array<{ content: string }> }) => {
      foldedTranscript = args.messages.map((m) => m.content).join('\n');
      return Promise.resolve({ choices: [{ message: { content: 'сводка' } }] });
    });
    embeddingsCreate.mockResolvedValue({ data: [{ embedding: new Array(1536).fill(0.01) }] });

    await service.append(CONV_ID, userMsg);

    const chunk = tables['memory_chunks']?.[0];
    expect(chunk?.['created_at']).toBe('2020-01-01T00:08:00.000Z'); // граница
    // s-9 (коллизия по created_at с границей) свёрнут вместе с границей — не потерян.
    expect(foldedTranscript).toContain('s 9 collision');

    // И в loadContext он не дублируется как «свежий»: хвост строго ПОСЛЕ границы.
    const ctx = await service.loadContext(CONV_ID);
    expect(ctx.recentMessages.some((m) => m.text === 's 9 collision')).toBe(false);
  });

  it('B8: created_at сводки = граница последнего свёрнутого сообщения (не время вставки)', async () => {
    // Сид раньше fake-insert EPOCH (2023), чтобы добавленное сообщение стало новейшим.
    // tail asc = [s-0..s-19 (2020), appended (2023)]; окно RECENT_WINDOW=12 остаётся несвёрнутым,
    // сворачиваются первые 9 (s-0..s-8) → граница = s-8.
    const seed = Array.from({ length: 20 }, (_, i) =>
      msg(`s-${i}`, `s ${i}`, `2020-01-01T00:${String(i).padStart(2, '0')}:00.000Z`),
    );
    const { service, tables, chatCreate, embeddingsCreate } = setup({ messages: seed });
    chatCreate.mockResolvedValue({ choices: [{ message: { content: 'сводка' } }] });
    embeddingsCreate.mockResolvedValue({ data: [{ embedding: new Array(1536).fill(0.01) }] });

    await service.append(CONV_ID, userMsg); // 21-е (новейшее) — триггер свёртки

    const chunk = tables['memory_chunks']?.[0];
    expect(chunk).toBeTruthy();
    expect(chunk?.['created_at']).toBe('2020-01-01T00:08:00.000Z'); // граница, не now/insert-time
  });
});

describe('MemoryService — регресс «нет цен/остатков в памяти» (линза владения)', () => {
  it('код-скраб удаляет цены/остатки из сводки, даже если модель их «протекла»', async () => {
    const { service, tables, chatCreate, embeddingsCreate } = setup({ messages: manyMessages(20) });
    // Модель «протекает» цену и остаток (плюс дозировка — контроль, что её не задели).
    const leaky =
      'Клиент интересовался тонометром Omron за 18 900 ₸, в наличии 7 шт. ' +
      'Также упоминалась цена 5000 тг. Рекомендовано принимать 2 раза в день.';
    chatCreate.mockResolvedValue({ choices: [{ message: { content: leaky } }] });
    embeddingsCreate.mockResolvedValue({ data: [{ embedding: new Array(1536).fill(0.01) }] });

    await service.append(CONV_ID, { sender: 'client', kind: 'text', text: 'оформляю' });

    const chunk = tables['memory_chunks']?.[0];
    expect(chunk).toBeTruthy();
    const summary = chunk?.['summary'] as string;
    // ЦЕНЫ и ОСТАТКИ вычищены кодом (не промптом).
    expect(summary).not.toMatch(/\d+\s*(₸|тг|тенге|kzt)/i);
    expect(summary).not.toMatch(/в наличии\s*\d+|остаток\s*\d+|\d+\s*шт/i);
    // Контроль: дозировка не пострадала.
    expect(summary).toContain('2 раза в день');
    // Эмбеддинг записан текстовым форматом pgvector.
    expect(typeof chunk?.['embedding']).toBe('string');
    expect((chunk?.['embedding'] as string).startsWith('[')).toBe(true);
  });

  it('stripStockPrice: прямой юнит + контроль дозировки', () => {
    expect(stripStockPrice('цена 18 900 ₸')).not.toMatch(/\d/);
    expect(stripStockPrice('в наличии 7 шт')).not.toMatch(/\d/);
    expect(stripStockPrice('остаток 5 штук')).not.toMatch(/\d/);
    expect(stripStockPrice('5000 тенге')).not.toMatch(/\d/);
    // Дозировка/частота — не трогаем.
    expect(stripStockPrice('принимать 2 раза в день')).toBe('принимать 2 раза в день');
  });

  it('B5: вырезает ОБЕ границы ценового диапазона («от N до M ₸/тенге»)', () => {
    const out = stripStockPrice('от 5000 до 9000 тенге');
    expect(out).not.toContain('5000'); // нижняя граница раньше утекала
    expect(out).not.toContain('9000');
    expect(out).not.toMatch(/\d/);
    // Контроль: дозировочный диапазон без валюты не трогаем.
    expect(stripStockPrice('от 1 до 2 таблеток')).toBe('от 1 до 2 таблеток');
  });
});

describe('MemoryService.loadContext', () => {
  it('возвращает свежие сообщения в хронологическом порядке + последнюю сводку', async () => {
    const { service } = setup({
      messages: [
        msg('m1', 'первое', '2026-02-01T00:00:01.000Z'),
        msg('m2', 'второе', '2026-02-01T00:00:02.000Z'),
        msg('m3', 'третье', '2026-02-01T00:00:03.000Z'),
      ],
      memory_chunks: [
        { id: 'k1', conversation_id: CONV_ID, summary: 'сводка', embedding: null, created_at: '2026-02-01T00:00:00.000Z' },
      ],
    });

    const ctx = await service.loadContext(CONV_ID);

    expect(ctx.recentMessages.map((m) => m.text)).toEqual(['первое', 'второе', 'третье']);
    expect(ctx.summary).toBe('сводка');
    expect(ctx.relevant).toBeUndefined();
  });

  it('B1: 13–19 несвёрнутых (сводки ещё нет) → loadContext возвращает ВСЕ, без зазора', async () => {
    // 19 сообщений, сводки нет (порог свёртки 20 ещё не достигнут). Уточнение «размер корсета»
    // на позиции 6 (13 ходов назад) — вне старого окна RECENT_WINDOW=12 → раньше было невидимо.
    const rows = manyMessages(19);
    rows[6] = msg('m-corset', 'размер корсета M', '2026-02-01T00:06:00.000Z');
    const { service } = setup({ messages: rows });

    const ctx = await service.loadContext(CONV_ID);

    expect(ctx.recentMessages).toHaveLength(19);
    expect(ctx.recentMessages.some((m) => m.text === 'размер корсета M')).toBe(true);
  });
});

describe('MemoryService.recall', () => {
  it('ранжирует чанки по косинусной близости к запросу', async () => {
    const { service, embeddingsCreate } = setup({
      memory_chunks: [
        { id: 'a', conversation_id: CONV_ID, summary: 'про тонометр', embedding: [1, 0, 0], created_at: '2026-02-01T00:00:02.000Z' },
        { id: 'b', conversation_id: CONV_ID, summary: 'про ингалятор', embedding: [0, 1, 0], created_at: '2026-02-01T00:00:01.000Z' },
      ],
    });
    embeddingsCreate.mockResolvedValue({ data: [{ embedding: [0.9, 0.1, 0] }] });

    const result = await service.recall(CONV_ID, 'тонометр');

    expect(result[0]).toBe('про тонометр');
  });

  it('пустой запрос → пустой результат, без обращения к OpenAI', async () => {
    const { service, embeddingsCreate } = setup();
    expect(await service.recall(CONV_ID, '   ')).toEqual([]);
    expect(embeddingsCreate).not.toHaveBeenCalled();
  });
});
