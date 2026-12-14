// OWNER: PROMPT 10 — тесты createTools. Замоканы все сервисы. Ключевое: knowledge_search НЕ
// отдаёт sources, но отдаёт kbChunks для grounding; цена только при qty>0, find_analog ограничен.

import { describe, expect, it, vi } from 'vitest';
import { createLogger, type Logger } from '../../config/logger.js';
import {
  TOOL_NAMES,
  type ConversationService,
  type Stock,
  type Tool,
  type ToolContext,
} from '../../domain/index.js';
import { createTools, type ToolsDeps } from '../tools.js';

const CONV_ID = 'cv-1';
const CLIENT_ID = 'c-1';

function stock(price: number, available = true, qty = 5): Stock {
  return { productId: 'p', available, qty, price, checkedAt: 0 };
}

const emptyCart = () => ({ conversationId: CONV_ID, items: [], total: 0 });

/** Замоканные сервисы. mocks — отдельные Mock-значения для assert (минует unbound-method). */
function makeDeps(over: Partial<ToolsDeps> = {}) {
  const logger = createLogger({ sink: () => {} });
  const knowledgeQuery = vi.fn();
  const cartAddItem = vi.fn().mockResolvedValue(emptyCart());
  const cartViewCart = vi.fn().mockResolvedValue(emptyCart());
  const cartUpdateItem = vi.fn().mockResolvedValue(emptyCart());
  const escalate = vi.fn().mockResolvedValue({});
  const updateClient = vi.fn().mockResolvedValue({});
  const logEvent = vi.fn().mockResolvedValue(undefined);

  const deps: ToolsDeps = {
    knowledge: { query: knowledgeQuery },
    inventory: {
      findProducts: vi.fn().mockResolvedValue([]),
      getStock: vi.fn().mockResolvedValue(stock(0)),
      listByCategory: vi.fn().mockResolvedValue([]),
      getProduct: vi.fn().mockResolvedValue(null),
      getStockByWarehouse: vi.fn().mockResolvedValue([]),
      isAvailable: vi.fn().mockResolvedValue(false),
      checkAvailability: vi.fn().mockResolvedValue({ status: 'out_of_stock' }),
      getRetailPrice: vi.fn().mockResolvedValue(null),
      getCategoryPriceRange: vi.fn().mockResolvedValue(null),
    },
    productSearch: { resolve: vi.fn().mockResolvedValue({ status: 'none', top: null, candidates: [] }) },
    cart: {
      addItem: cartAddItem,
      viewCart: cartViewCart,
      updateItem: cartUpdateItem,
      buildOrderSummary: vi.fn(),
    },
    escalation: { escalate, resolve: vi.fn() },
    conversations: { updateClient, logEvent } as unknown as ConversationService,
    logger,
    ...over,
  };
  const mocks = { knowledgeQuery, cartAddItem, cartViewCart, cartUpdateItem, escalate, updateClient, logEvent };
  return { deps, logger, mocks };
}

function makeCtx(logger: Logger): ToolContext {
  return {
    conversationId: CONV_ID,
    clientId: CLIENT_ID,
    channel: 'baileys',
    from: '77010000001',
    language: 'ru',
    logger,
  };
}

function byName(tools: Tool[], name: string): Tool {
  const tool = tools.find((t) => t.name === name);
  if (!tool) throw new Error(`нет инструмента ${name}`);
  return tool;
}

describe('createTools — состав', () => {
  it('ровно 9 инструментов с каноническими именами', () => {
    const { deps } = makeDeps();
    const tools = createTools(deps);
    expect(tools).toHaveLength(9);
    expect(tools.map((t) => t.name).sort()).toEqual([...TOOL_NAMES].sort());
  });
});

describe('knowledge_search — sources не утекают, chunks идут в evidence', () => {
  it('возвращает {answer,kbChunks}, sources логирует, но НЕ отдаёт модели', async () => {
    const { deps, logger, mocks } = makeDeps();
    mocks.knowledgeQuery.mockResolvedValue({
      answer: 'Подходит ингалятор X',
      sources: ['secret/internal.md', 'doc2.md'],
      chunks: ['сырой чанк ### References\nsecret.docx'],
    });
    const infoSpy = vi.spyOn(logger, 'info');
    const ctx = makeCtx(logger);

    const result = (await byName(createTools(deps), 'knowledge_search').execute(
      { query: 'что подойдёт?' },
      ctx,
    )) as Record<string, unknown>;

    expect(mocks.knowledgeQuery).toHaveBeenCalledWith('что подойдёт?', {
      topK: 6,
      cosineThreshold: 0.2,
    });
    expect(result).toEqual({ found: true, answer: 'Подходит ингалятор X', kbChunks: ['сырой чанк'] });
    expect('sources' in result).toBe(false);
    expect(infoSpy).toHaveBeenCalled(); // источники ушли в лог
  });

  it('вырезает посторонние цены и внешние бренды из ответа LightRAG (не сбивает прайс)', async () => {
    const { deps, logger, mocks } = makeDeps();
    mocks.knowledgeQuery.mockResolvedValue({
      answer: 'Компрессорный ингалятор Omron CompAir стоит 28 900 ₸ и превращает лекарство в аэрозоль.',
      sources: [],
      chunks: ['Ингалятор B.Well WN-115 стоит 18 500 ₸, подходит для детей.'],
    });
    const result = (await byName(createTools(deps), 'knowledge_search').execute(
      { query: 'что такое ингалятор?' },
      makeCtx(logger),
    )) as { answer: string; kbChunks: string[] };

    expect(result.answer).not.toMatch(/Omron|CompAir|28\s*900/i);
    expect(result.answer).toContain('превращает лекарство в аэрозоль');
    expect(result.kbChunks[0]).not.toMatch(/B\.Well|18\s*500/i);
    expect(result.kbChunks[0]).toContain('подходит для детей');
  });
});

describe('check_availability — единый официальный прайс-справочник', () => {
  it('категория из прайса («ингалятор») → found=true, catalog_in_stock, без эскалации', async () => {
    const { deps, logger } = makeDeps();
    const result = (await byName(createTools(deps), 'check_availability').execute(
      { query: 'ингалятор' },
      makeCtx(logger),
    )) as Record<string, unknown>;

    expect(result['found']).toBe(true);
    expect(result['disposition']).toBe('catalog_in_stock');
    expect(result['requiresConsultantHandoff']).toBe(false);
    expect(result['clientHint']).toMatch(/20 000/);
  });

  it('внешний бренд/модель («ингалятор Omron») → category_only_escalate + requiresConsultantHandoff=true', async () => {
    const { deps, logger } = makeDeps();
    const result = (await byName(createTools(deps), 'check_availability').execute(
      { query: 'ингалятор Omron' },
      makeCtx(logger),
    )) as Record<string, unknown>;

    expect(result['found']).toBe(true);
    expect(result['disposition']).toBe('category_only_escalate');
    expect(result['requiresConsultantHandoff']).toBe(true);
    expect(result['externalBrandsOrModels']).toEqual(['Omron']);
    expect(result['clientHint']).toMatch(/БЕЗ привязки к бренду\/модели/i);
  });

  it('отсутствующий товар («слуховые аппараты») → not_in_catalog + смежные батарейки + передача консультанту', async () => {
    const { deps, logger } = makeDeps();
    const result = (await byName(createTools(deps), 'check_availability').execute(
      { query: 'слуховые аппараты' },
      makeCtx(logger),
    )) as Record<string, unknown>;

    expect(result['found']).toBe(false);
    expect(result['disposition']).toBe('not_in_catalog');
    expect(result['requiresConsultantHandoff']).toBe(true);
    expect((result['relatedItems'] as Array<Record<string, unknown>>)[0]?.['id']).toBe(
      'hearing-aid-batteries',
    );
    expect(result['clientHint']).toMatch(/НЕ говори «Да, есть в наличии»/i);
  });

  it('фотолампа от желтушки → rental_only без цены и с передачей консультанту', async () => {
    const { deps, logger } = makeDeps();
    const result = (await byName(createTools(deps), 'check_availability').execute(
      { query: 'фотолампа от желтушки' },
      makeCtx(logger),
    )) as Record<string, unknown>;

    expect(result['disposition']).toBe('rental_only');
    expect(result['requiresConsultantHandoff']).toBe(true);
    expect(result['clientHint']).toMatch(/только в аренду/i);
  });

  it('трость 4-опорная → исправленная цена 9 000 – 9 500 ₸ (не 90 000)', async () => {
    const { deps, logger } = makeDeps();
    const result = (await byName(createTools(deps), 'check_availability').execute(
      { query: 'трость 4х ножка' },
      makeCtx(logger),
    )) as Record<string, unknown>;

    const matched = result['matchedItems'] as Array<Record<string, unknown>>;
    expect(matched).toHaveLength(1);
    expect(matched[0]?.['minPrice']).toBe(9000);
    expect(matched[0]?.['maxPrice']).toBe(9500);
  });
});

describe('find_analog — та же категория, только доступные в рознице (без цены)', () => {
  it('исключает недоступные в рознице и отдаёт максимум 2 аналога', async () => {
    const avail: Record<string, 'in_stock' | 'out_of_stock'> = {
      p2: 'in_stock',
      p3: 'in_stock',
      p4: 'out_of_stock', // нет в рознице — исключить
      p5: 'in_stock',
    };
    const { deps, logger } = makeDeps({
      inventory: {
        findProducts: vi.fn().mockResolvedValue([{ id: 'p1', name: 'База', category: 'cat' }]),
        listByCategory: vi.fn().mockResolvedValue([
          { id: 'p1', name: 'База', category: 'cat' },
          { id: 'p2', name: 'Аналог-1', category: 'cat' },
          { id: 'p3', name: 'Аналог-2', category: 'cat' },
          { id: 'p4', name: 'Нет в наличии', category: 'cat' },
          { id: 'p5', name: 'Третий лишний', category: 'cat' },
        ]),
        checkAvailability: vi
          .fn()
          .mockImplementation((id: string) => Promise.resolve({ status: avail[id] ?? 'out_of_stock' })),
        getProduct: vi.fn(),
      } as unknown as ToolsDeps['inventory'],
    });

    const result = (await byName(createTools(deps), 'find_analog').execute(
      { product: 'база' },
      makeCtx(logger),
    )) as { analogs: { productRef: string }[] };

    expect(result.analogs.map((a) => a.productRef)).toEqual(['p2', 'p3']); // доступные, без базы/p4; максимум 2
    // цена в аналогах не возвращается (бот цену не называет)
    expect(result.analogs.every((a) => !('price' in a))).toBe(true);
  });
});

describe('cart_* — делегирование с ctx.conversationId', () => {
  it('cart_add передаёт conversationId и аргументы в CartService', async () => {
    const { deps, logger, mocks } = makeDeps();
    const result = (await byName(createTools(deps), 'cart_add').execute(
      { productRef: 'p1', qty: 2 },
      makeCtx(logger),
    )) as { pricingHidden: boolean };
    expect(mocks.cartAddItem).toHaveBeenCalledWith(CONV_ID, { productRef: 'p1', qty: 2 });
    expect(result.pricingHidden).toBe(true);
  });

  it('cart_update принимает qty=0 (удаление)', async () => {
    const { deps, logger, mocks } = makeDeps();
    await byName(createTools(deps), 'cart_update').execute({ productRef: 'p1', qty: 0 }, makeCtx(logger));
    expect(mocks.cartUpdateItem).toHaveBeenCalledWith(CONV_ID, { productRef: 'p1', qty: 0 });
  });

  it('cart_view читает корзину диалога', async () => {
    const { deps, logger, mocks } = makeDeps();
    const result = (await byName(createTools(deps), 'cart_view').execute(
      {},
      makeCtx(logger),
    )) as { pricingHidden: boolean };
    expect(mocks.cartViewCart).toHaveBeenCalledWith(CONV_ID);
    expect(result.pricingHidden).toBe(true);
  });
});

describe('save_client_info', () => {
  it('сохраняет телефон/город по ctx.clientId и пишет событие', async () => {
    const { deps, logger, mocks } = makeDeps();
    const result = (await byName(createTools(deps), 'save_client_info').execute(
      { city: 'Алматы' },
      makeCtx(logger),
    )) as { saved: boolean; fields: string[] };

    expect(mocks.updateClient).toHaveBeenCalledWith(CLIENT_ID, { city: 'Алматы' });
    expect(mocks.logEvent).toHaveBeenCalledWith(
      CONV_ID,
      'client_info_saved',
      expect.objectContaining({ fields: ['city'] }),
    );
    expect(result.saved).toBe(true);
  });

  it('имя клиента через инструмент ЗАПРЕЩЕНО (первопричина фантомных клиентов) — name игнорируется схемой', async () => {
    const { deps, logger, mocks } = makeDeps();
    // name не входит в схему — zod его отбрасывает; нужно хотя бы phone/city, иначе валидация падает.
    await expect(
      byName(createTools(deps), 'save_client_info').execute(
        { name: 'Фантом' },
        makeCtx(logger),
      ),
    ).rejects.toThrow(/неверные аргументы/);
    expect(mocks.updateClient).not.toHaveBeenCalled();
  });

  it('пустой патч → ошибка валидации', async () => {
    const { deps, logger } = makeDeps();
    await expect(
      byName(createTools(deps), 'save_client_info').execute({}, makeCtx(logger)),
    ).rejects.toThrow(/неверные аргументы/);
  });
});

describe('escalate_to_manager', () => {
  it('валидирует reason и делегирует с conversationId', async () => {
    const { deps, logger, mocks } = makeDeps();
    await byName(createTools(deps), 'escalate_to_manager').execute(
      { reason: 'checkout', interest: 'тонометр', question: 'оплата', city: 'Алматы' },
      makeCtx(logger),
    );
    expect(mocks.escalate).toHaveBeenCalledWith({
      conversationId: CONV_ID,
      reason: 'checkout',
      // ctx.from — ключ резолва: консультанту уходит реальный номер (Baileys достанет из senderPn),
      // а не «…@lid»; суть/город собирает модель (interest/question/city); ctx.channel —
      // канал-источник клиента для строки «Канал: WhatsApp/Instagram» в уведомлении.
      context: {
        phone: '77010000001',
        interest: 'тонометр',
        question: 'оплата',
        city: 'Алматы',
        channel: 'baileys',
      },
    });
  });

  it('недопустимый reason → ошибка валидации', async () => {
    const { deps, logger } = makeDeps();
    await expect(
      byName(createTools(deps), 'escalate_to_manager').execute({ reason: 'bad' }, makeCtx(logger)),
    ).rejects.toThrow(/неверные аргументы/);
  });

  it('принимает null в опциональных аргументах от Gemini (interest: null, city: null)', async () => {
    const { deps, logger, mocks } = makeDeps();
    await byName(createTools(deps), 'escalate_to_manager').execute(
      { reason: 'manual', interest: null, question: null, city: null },
      makeCtx(logger),
    );
    expect(mocks.escalate).toHaveBeenCalledWith({
      conversationId: CONV_ID,
      reason: 'manual',
      context: {
        phone: '77010000001',
        interest: undefined,
        question: undefined,
        city: undefined,
        channel: 'baileys',
      },
    });
  });
});

describe('валидация аргументов', () => {
  it('knowledge_search без query → execute бросает (агент вернёт {error})', async () => {
    const { deps, logger } = makeDeps();
    await expect(
      byName(createTools(deps), 'knowledge_search').execute({}, makeCtx(logger)),
    ).rejects.toThrow(/неверные аргументы/);
  });
});

describe('escalate_to_manager — актуальное описание с 3 случаями (manual, checkout, out_of_scope)', () => {
  it('description escalate_to_manager содержит manual, checkout и out_of_scope', () => {
    const { deps } = makeDeps();
    const tool = byName(createTools(deps), 'escalate_to_manager');
    expect(tool.description).toContain('reason=manual');
    expect(tool.description).toContain('reason=checkout');
    expect(tool.description).toContain('reason=out_of_scope');
  });
});
