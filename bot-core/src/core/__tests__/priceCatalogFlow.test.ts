import { describe, expect, it, vi } from 'vitest';
import type OpenAI from 'openai';
import type { AppConfig } from '../../config/env.js';
import { createLogger } from '../../config/logger.js';
import type {
  ChannelAdapter,
  ConversationService,
  EscalationService,
  IncomingMessage,
  MemoryService,
  PromptBuilder,
  SpeechService,
  ToolInvocation,
} from '../../domain/index.js';
import { createAgentRunner } from '../agent.js';
import { classifyIntent, groundingGate, splitSentences } from '../guardrails.js';
import { createOrchestrator } from '../orchestrator.js';
import {
  formatCatalogSectionForPrompt,
  lookupPriceCatalog,
  PRICE_CATALOG,
  sanitizeExternalKnowledgeText,
} from '../priceCatalog.js';
import { detectCatalogConsultantHandoff } from '../priceHandoff.js';
import { LANGUAGE_AND_SCRIPT_LOCK, mixesLanguages } from '../prompt.js';
import { createTools, type ToolsDeps } from '../tools.js';

function makeLogger() {
  return createLogger({ level: 'error', sink: () => {} });
}

function makeTools(knowledgeImpl = vi.fn().mockResolvedValue({ answer: '', chunks: [] })) {
  const logger = makeLogger();
  const escalate = vi.fn().mockResolvedValue(undefined);
  const deps: ToolsDeps = {
    knowledge: { query: knowledgeImpl },
    inventory: {
      findProducts: vi.fn().mockResolvedValue([]),
      getStock: vi.fn(),
      listByCategory: vi.fn().mockResolvedValue([]),
      getProduct: vi.fn().mockResolvedValue(null),
      getStockByWarehouse: vi.fn().mockResolvedValue([]),
      isAvailable: vi.fn().mockResolvedValue(false),
      checkAvailability: vi.fn().mockResolvedValue({ status: 'unknown' }),
      getRetailPrice: vi.fn().mockResolvedValue(null),
      getCategoryPriceRange: vi.fn().mockResolvedValue(null),
    },
    productSearch: { resolve: vi.fn().mockResolvedValue({ status: 'none', top: null, candidates: [] }) },
    cart: {
      addItem: vi.fn(),
      viewCart: vi.fn(),
      updateItem: vi.fn(),
      buildOrderSummary: vi.fn(),
    },
    escalation: { escalate, resolve: vi.fn() },
    conversations: { updateClient: vi.fn(), logEvent: vi.fn().mockResolvedValue(undefined) } as unknown as ConversationService,
    logger,
  };
  return { tools: createTools(deps), logger, escalate };
}

describe('priceCatalog — точность официального прайс-справочника', () => {
  it('содержит все ключевые позиции с точными ценами, единицами и исправлениями', () => {
    const byId = new Map(PRICE_CATALOG.map((e) => [e.id, e]));

    expect(byId.get('wheelchairs')?.exactPrices).toEqual([89000, 90000, 92000, 102000, 126000, 160000]);
    expect(byId.get('walkers-rollators')?.exactPrices).toEqual([24000, 25000, 27000, 40000, 80000]);
    expect(byId.get('cane-quad')).toMatchObject({ minPrice: 9000, maxPrice: 9500 });
    expect(byId.get('phototherapy-lamp')?.priceMode).toBe('rental_only');
    expect(byId.get('darsonval')).toMatchObject({ priceMode: 'from', minPrice: 19000, maxPrice: null });
    expect(byId.get('lyapko-applicator')).toMatchObject({ priceMode: 'from', minPrice: 7000, maxPrice: null });
    expect(byId.get('colostomy-coloplast')).toMatchObject({ minPrice: 1300, unit: { ru: 'за 1 шт.', kz: '1 данасы' } });
    expect(byId.get('pulse-oximeter')).toMatchObject({ minPrice: 14800, maxPrice: 25000 });
    expect(byId.get('medical-masks')?.unit?.ru).toBe('за 1 шт.');
    expect(byId.get('shoe-covers')?.unit?.ru).toBe('за 1 пару');
    expect(byId.get('gift-bracelets')?.group).toBe('Медицинские украшения и сувениры');
  });

  it('слуховые аппараты отсутствуют в прайсе, смежные батарейки предлагаются отдельно', () => {
    const res = lookupPriceCatalog('Сколько стоят слуховые аппараты?');
    expect(res.status).toBe('not_in_catalog');
    expect(res.matchedItems).toHaveLength(0);
    expect(res.relatedItems.map((e) => e.id)).toEqual(['hearing-aid-batteries']);
    expect(res.requiresConsultantHandoff).toBe(true);
  });

  it('запрос на батарейки для слухового аппарата находит их напрямую без эскалации', () => {
    const res = lookupPriceCatalog('Батарейки на слуховой аппарат почем?');
    expect(res.status).toBe('matched');
    expect(res.matchedItems.map((e) => e.id)).toEqual(['hearing-aid-batteries']);
    expect(res.requiresConsultantHandoff).toBe(false);
  });

  it('поручни для ванной не пересекаются со стулом для ванной', () => {
    const res = lookupPriceCatalog('Поручни для ванной сколько стоят?');
    expect(res.matchedItems.map((e) => e.id)).toEqual(['handrails']);
  });

  it('раздел 27 для промпта формируется прямо из PRICE_CATALOG без Omron/B.Well', () => {
    const section = formatCatalogSectionForPrompt();
    expect(section).toContain('ЕДИНЫЙ ОФИЦИАЛЬНЫЙ СПРАВОЧНИК ЦЕН');
    expect(section).toContain('9 000');
    expect(section).toContain('9 500');
    expect(section).toContain('только в аренду');
    expect(section).toContain('Coloplast');
    expect(section).not.toMatch(/Omron|B\.Well|Little Doctor/i);
  });

  it('sanitizeExternalKnowledgeText вырезает цены и внешние бренды из LightRAG', () => {
    const cleaned = sanitizeExternalKnowledgeText(
      'Ингалятор Omron CompAir за 28 900 ₸ или B.Well WN-115 от 15 до 20 тысяч тенге подходит для домашнего использования.',
    );
    expect(cleaned).not.toMatch(/Omron|CompAir|B\.Well|WN-115|28\s*900|15|20/i);
    expect(cleaned).toContain('подходит для домашнего использования');
  });
});

describe('groundingGate + catalog — блок выдуманных цен, брендов и верхних границ (RU и KZ)', () => {
  it('блокирует «ингаляторы Omron стоят 20 000 ₸» (привязка цены к внешнему бренду)', async () => {
    const { tools, logger } = makeTools();
    const check = tools.find((t) => t.name === 'check_availability')!;
    const res = await check.execute(
      { query: 'ингаляторы Omron' },
      { conversationId: 'c1', clientId: 'u1', channel: 'baileys', from: '7701', language: 'ru', logger },
    );
    const inv: ToolInvocation[] = [{ name: 'check_availability', args: { query: 'ингаляторы Omron' }, result: res }];

    const bad = groundingGate({
      draft: 'Ингаляторы Omron стоят 20 000 ₸.',
      intent: classifyIntent('Сколько стоят ингаляторы Omron?'),
      invocations: inv,
      language: 'ru',
      query: 'Сколько стоят ингаляторы Omron?',
    });
    expect(bad.fallback).toBe(true);
    expect(bad.reason).toBe('brand_price_binding');

    const good = groundingGate({
      draft:
        'Ингаляторы у нас от 20 000 до 52 000 ₸, ультразвуковые небулайзеры — от 27 000 до 38 500 ₸. ' +
        'По конкретной модели Omron наличие и стоимость подскажет наш консультант — передаю диалог ему.',
      intent: classifyIntent('Сколько стоят ингаляторы Omron?'),
      invocations: inv,
      language: 'ru',
      query: 'Сколько стоят ингаляторы Omron?',
    });
    expect(good.fallback).toBe(false);
  });

  it('блокирует «слуховые аппараты стоят 20 000 – 30 000 ₸» и «Да, есть в наличии»', async () => {
    const { tools, logger } = makeTools();
    const check = tools.find((t) => t.name === 'check_availability')!;
    const res = await check.execute(
      { query: 'слуховые аппараты' },
      { conversationId: 'c1', clientId: 'u1', channel: 'baileys', from: '7701', language: 'ru', logger },
    );
    const inv: ToolInvocation[] = [{ name: 'check_availability', args: { query: 'слуховые аппараты' }, result: res }];

    const badPrice = groundingGate({
      draft: 'Слуховые аппараты стоят от 20 000 до 30 000 ₸.',
      intent: classifyIntent('Сколько стоят слуховые аппараты?'),
      invocations: inv,
      language: 'ru',
      query: 'Сколько стоят слуховые аппараты?',
    });
    expect(badPrice.fallback).toBe(true);
    expect(badPrice.reason).toBe('ungrounded_price');

    const badAvail = groundingGate({
      draft: 'Да, слуховые аппараты есть в наличии.',
      intent: classifyIntent('Есть слуховые аппараты?'),
      invocations: inv,
      language: 'ru',
      query: 'Есть слуховые аппараты?',
    });
    expect(badAvail.fallback).toBe(true);
    expect(badAvail.reason).toBe('ungrounded_availability');

    const badSingleSentence = groundingGate({
      draft:
        'Слуховых аппаратов у нас нет в прайсе, есть только батарейки на слуховой аппарат — от 1 500 до 2 100 ₸.',
      intent: classifyIntent('Сколько стоят слуховые аппараты?'),
      invocations: inv,
      language: 'ru',
      query: 'Сколько стоят слуховые аппараты?',
    });
    expect(badSingleSentence.fallback).toBe(true);

    const good = groundingGate({
      draft:
        'Слуховых аппаратов у нас в прайсе нет. Есть батарейки для слуховых аппаратов — от 1 500 до 2 100 ₸. ' +
        'По самому аппарату уточнит консультант — передаю диалог ему.',
      intent: classifyIntent('Сколько стоят слуховые аппараты?'),
      invocations: inv,
      language: 'ru',
      query: 'Сколько стоят слуховые аппараты?',
    });
    expect(good.fallback).toBe(false);
  });

  it('блокирует выдуманную верхнюю границу для позиции «от 19 000» (Дарсонваль) и любую цену на фотолампу', async () => {
    const { tools, logger } = makeTools();
    const check = tools.find((t) => t.name === 'check_availability')!;
    const ctx = { conversationId: 'c1', clientId: 'u1', channel: 'baileys' as const, from: '7701', language: 'ru' as const, logger };

    const darsonvalRes = await check.execute({ query: 'аппарат дарсонваль' }, ctx);
    const badDarsonval = groundingGate({
      draft: 'Аппарат Дарсонваль стоит от 19 000 до 45 000 ₸.',
      intent: classifyIntent('Сколько стоит аппарат Дарсонваль?'),
      invocations: [{ name: 'check_availability', args: { query: 'аппарат дарсонваль' }, result: darsonvalRes }],
      language: 'ru',
      query: 'Сколько стоит аппарат Дарсонваль?',
    });
    expect(badDarsonval.fallback).toBe(true);
    expect(badDarsonval.reason).toBe('ungrounded_price');

    const lampRes = await check.execute({ query: 'фотолампа от желтушки' }, ctx);
    const badLamp = groundingGate({
      draft: 'Фотолампа от желтушки стоит 15 000 ₸.',
      intent: classifyIntent('Сколько стоит фотолампа от желтушки?'),
      invocations: [{ name: 'check_availability', args: { query: 'фотолампа от желтушки' }, result: lampRes }],
      language: 'ru',
      query: 'Сколько стоит фотолампа от желтушки?',
    });
    expect(badLamp.fallback).toBe(true);
    expect(badLamp.reason).toBe('ungrounded_price');
  });

  it('казахский язык: одинаково жёстко блокирует выдуманную цену/бренд на KZ', async () => {
    const { tools, logger } = makeTools();
    const check = tools.find((t) => t.name === 'check_availability')!;
    const ctx = { conversationId: 'c1', clientId: 'u1', channel: 'baileys' as const, from: '7701', language: 'kz' as const, logger };

    const res = await check.execute({ query: 'мүгедектер арбасы қанша тұрады?' }, ctx);
    const badKz = groundingGate({
      draft: 'Мүгедектер арбасы 50 000 теңге тұрады.',
      intent: classifyIntent('мүгедектер арбасы қанша тұрады?'),
      invocations: [{ name: 'check_availability', args: { query: 'мүгедектер арбасы қанша тұрады?' }, result: res }],
      language: 'kz',
      query: 'мүгедектер арбасы қанша тұрады?',
    });
    expect(badKz.fallback).toBe(true);
    expect(badKz.reason).toBe('ungrounded_price');
  });

  it('разрешает бренды из официального прайса (Coloplast, Абуцел, Ляпко)', async () => {
    const { tools, logger } = makeTools();
    const check = tools.find((t) => t.name === 'check_availability')!;
    const ctx = { conversationId: 'c1', clientId: 'u1', channel: 'baileys' as const, from: '7701', language: 'ru' as const, logger };

    const res = await check.execute({ query: 'калоприемник Coloplast' }, ctx);
    const ok = groundingGate({
      draft: 'Калоприёмник Coloplast стоит 1 300 ₸ за 1 шт. Подскажите, сколько штук вам нужно?',
      intent: classifyIntent('Сколько стоит калоприемник Coloplast?'),
      invocations: [{ name: 'check_availability', args: { query: 'калоприемник Coloplast' }, result: res }],
      language: 'ru',
      query: 'Сколько стоит калоприемник Coloplast?',
    });
    expect(ok.fallback).toBe(false);
  });
});

describe('AgentRunner + Orchestrator — автокоррекция, детерминированный резерв и реальная пауза', () => {
  it('AgentRunner при попытке выдать «Ингалятор Omron стоит 20 000 ₸» делает 1 коррекцию и исправляет ответ', async () => {
    const create = vi
      .fn()
      // 1-й вызов: модель запрашивает check_availability
      .mockResolvedValueOnce({
        choices: [
          {
            index: 0,
            finish_reason: 'tool_calls',
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [
                {
                  id: 'c1',
                  type: 'function',
                  function: { name: 'check_availability', arguments: JSON.stringify({ query: 'ингалятор Omron' }) },
                },
              ],
            },
          },
        ],
      })
      // 2-й вызов: модель нарушает правило (вяжет цену к Omron)
      .mockResolvedValueOnce({
        choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'Ингалятор Omron стоит 20 000 ₸.' } }],
      })
      // 3-й вызов (автокоррекция): модель выдает корректный ответ по прайсу
      .mockResolvedValueOnce({
        choices: [
          {
            index: 0,
            finish_reason: 'stop',
            message: {
              role: 'assistant',
              content:
                'Ингаляторы у нас от 20 000 до 52 000 ₸, ультразвуковые небулайзеры — от 27 000 до 38 500 ₸. ' +
                'По конкретной модели Omron наличие и стоимость подскажет наш консультант — передаю диалог ему.',
            },
          },
        ],
      });

    const openai = { chat: { completions: { create } } } as unknown as OpenAI;
    const config = { openai: { model: 'gpt-test' }, llm: { provider: 'openai' } } as unknown as AppConfig;
    const { tools, logger } = makeTools();
    const runner = createAgentRunner({ openai, config, logger });

    const out = await runner.run({
      systemPrompt: 'sys',
      history: [],
      userMessage: 'Сколько стоят ингаляторы Omron?',
      tools,
      context: { conversationId: 'c1', clientId: 'u1', channel: 'baileys', from: '7701', language: 'ru', logger },
    });

    expect(create).toHaveBeenCalledTimes(3);
    expect(out.reply).not.toMatch(/Omron стоит 20\s*000/i);
    expect(out.reply).toContain('20 000');
    expect(detectCatalogConsultantHandoff(out.toolInvocations)).not.toBeNull();
  });

  it('если и повторная попытка выдумывает цену на слуховые аппараты — срабатывает детерминированный ответ по прайсу', async () => {
    const create = vi
      .fn()
      .mockResolvedValueOnce({
        choices: [
          {
            index: 0,
            finish_reason: 'tool_calls',
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [
                {
                  id: 'c1',
                  type: 'function',
                  function: { name: 'check_availability', arguments: JSON.stringify({ query: 'слуховые аппараты' }) },
                },
              ],
            },
          },
        ],
      })
      .mockResolvedValueOnce({
        choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'Слуховые аппараты стоят 25 000 ₸.' } }],
      })
      .mockResolvedValueOnce({
        choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'Слуховые аппараты от 20 000 до 30 000 ₸.' } }],
      });

    const openai = { chat: { completions: { create } } } as unknown as OpenAI;
    const config = { openai: { model: 'gpt-test' }, llm: { provider: 'openai' } } as unknown as AppConfig;
    const { tools, logger } = makeTools();
    const runner = createAgentRunner({ openai, config, logger });

    const out = await runner.run({
      systemPrompt: 'sys',
      history: [],
      userMessage: 'Сколько стоят слуховые аппараты?',
      tools,
      context: { conversationId: 'c1', clientId: 'u1', channel: 'baileys', from: '7701', language: 'ru', logger },
    });

    expect(out.reply).not.toMatch(/20\s*000|25\s*000|30\s*000/);
    expect(out.reply).toContain('Батарейки на слуховой аппарат');
    expect(out.reply).toContain('1 500');
    expect(out.reply).toContain('консультант');
  });

  it('Orchestrator: при запросе «ингалятор Omron» отправляет ответ и ставит бота на паузу (escalate)', async () => {
    const logger = makeLogger();
    const sendText = vi.fn().mockResolvedValue(undefined);
    const escalate = vi.fn().mockResolvedValue(undefined);
    const { tools } = makeTools();
    const checkTool = tools.find((t) => t.name === 'check_availability')!;
    const checkResult = await checkTool.execute(
      { query: 'ингалятор Omron' },
      { conversationId: 'conv-1', clientId: 'cl-1', channel: 'baileys', from: '7701', language: 'ru', logger },
    );

    const agentReply =
      'Ингаляторы у нас от 20 000 до 52 000 ₸. По конкретной модели Omron подскажет наш консультант — передаю диалог ему.';
    const orchestrator = createOrchestrator({
      channel: {
        onMessage: vi.fn(),
        start: vi.fn(),
        stop: vi.fn(),
        sendText,
        downloadMedia: vi.fn(),
        getContactInfo: vi.fn().mockReturnValue({ phone: '7701', name: 'Алия' }),
      } as unknown as ChannelAdapter,
      conversations: {
        resolve: vi.fn().mockResolvedValue({
          client: { id: 'cl-1', channel: 'baileys', channelUserId: '7701', name: 'Алия', phone: null, city: null, createdAt: '' },
          conversation: { id: 'conv-1', clientId: 'cl-1', channel: 'baileys', status: 'open', botEnabled: true, createdAt: '', lastMessageAt: '' },
        }),
        getById: vi.fn(),
        getClientByConversation: vi.fn(),
        isBotEnabled: vi.fn().mockResolvedValue(true),
        setBotEnabled: vi.fn().mockResolvedValue(undefined),
        setStatus: vi.fn(),
        touch: vi.fn().mockResolvedValue(undefined),
        updateClient: vi.fn(),
        logEvent: vi.fn().mockResolvedValue(undefined),
      } as unknown as ConversationService,
      memory: {
        loadContext: vi.fn().mockResolvedValue({ recentMessages: [], summary: null, relevant: [] }),
        append: vi.fn().mockResolvedValue(undefined),
        recall: vi.fn(),
      } as unknown as MemoryService,
      speech: { transcribe: vi.fn() } as unknown as SpeechService,
      agent: {
        run: vi.fn().mockResolvedValue({
          reply: agentReply,
          toolInvocations: [{ name: 'check_availability', args: { query: 'ингалятор Omron' }, result: checkResult }],
        }),
      },
      escalation: { escalate, resolve: vi.fn() } as unknown as EscalationService,
      promptBuilder: { build: vi.fn().mockReturnValue('SYS') } as unknown as PromptBuilder,
      tools,
      dedup: { isDuplicate: vi.fn().mockReturnValue(false), remember: vi.fn() },
      whitelist: { isAllowed: vi.fn().mockReturnValue(true) },
      config: {
        openai: { apiKey: 'k', model: 'm', visionModel: 'v' },
        manager: { timezone: 'Asia/Almaty', workStartHour: 9, workEndHour: 18, whatsapp: null },
        aggregation: { enabled: false, windowMs: 1000, maxMs: 5000, recoverySweepMs: 0 },
      } as unknown as AppConfig,
      logger,
    });

    const msg: IncomingMessage = {
      id: 'm1',
      channel: 'baileys',
      from: '7701',
      kind: 'text',
      text: 'Сколько стоит ингалятор Omron?',
      timestamp: Date.now(),
    };
    await orchestrator.handle(msg);

    expect(sendText).toHaveBeenCalledWith('7701', agentReply);
    expect(escalate).toHaveBeenCalledTimes(1);
    expect(escalate).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationId: 'conv-1',
        reason: 'out_of_scope',
        context: expect.objectContaining({ clientName: 'Алия', phone: '7701' }),
      }),
    );
  });

  it('Orchestrator: на общий вопрос «Сколько стоят ингаляторы?» отвечает БЕЗ эскалации (без паузы)', async () => {
    const logger = makeLogger();
    const sendText = vi.fn().mockResolvedValue(undefined);
    const escalate = vi.fn().mockResolvedValue(undefined);
    const { tools } = makeTools();
    const checkTool = tools.find((t) => t.name === 'check_availability')!;
    const checkResult = await checkTool.execute(
      { query: 'ингаляторы' },
      { conversationId: 'conv-2', clientId: 'cl-2', channel: 'baileys', from: '7702', language: 'ru', logger },
    );

    const agentReply = 'Ингаляторы у нас от 20 000 до 52 000 ₸. Подскажите, для кого подбираете?';
    const orchestrator = createOrchestrator({
      channel: {
        onMessage: vi.fn(),
        start: vi.fn(),
        stop: vi.fn(),
        sendText,
        downloadMedia: vi.fn(),
        getContactInfo: vi.fn().mockReturnValue({ phone: '7702', name: 'Марат' }),
      } as unknown as ChannelAdapter,
      conversations: {
        resolve: vi.fn().mockResolvedValue({
          client: { id: 'cl-2', channel: 'baileys', channelUserId: '7702', name: 'Марат', phone: null, city: null, createdAt: '' },
          conversation: { id: 'conv-2', clientId: 'cl-2', channel: 'baileys', status: 'open', botEnabled: true, createdAt: '', lastMessageAt: '' },
        }),
        getById: vi.fn(),
        getClientByConversation: vi.fn(),
        isBotEnabled: vi.fn().mockResolvedValue(true),
        setBotEnabled: vi.fn().mockResolvedValue(undefined),
        setStatus: vi.fn(),
        touch: vi.fn().mockResolvedValue(undefined),
        updateClient: vi.fn(),
        logEvent: vi.fn().mockResolvedValue(undefined),
      } as unknown as ConversationService,
      memory: {
        loadContext: vi.fn().mockResolvedValue({ recentMessages: [], summary: null, relevant: [] }),
        append: vi.fn().mockResolvedValue(undefined),
        recall: vi.fn(),
      } as unknown as MemoryService,
      speech: { transcribe: vi.fn() } as unknown as SpeechService,
      agent: {
        run: vi.fn().mockResolvedValue({
          reply: agentReply,
          toolInvocations: [{ name: 'check_availability', args: { query: 'ингаляторы' }, result: checkResult }],
        }),
      },
      escalation: { escalate, resolve: vi.fn() } as unknown as EscalationService,
      promptBuilder: { build: vi.fn().mockReturnValue('SYS') } as unknown as PromptBuilder,
      tools,
      dedup: { isDuplicate: vi.fn().mockReturnValue(false), remember: vi.fn() },
      whitelist: { isAllowed: vi.fn().mockReturnValue(true) },
      config: {
        openai: { apiKey: 'k', model: 'm', visionModel: 'v' },
        manager: { timezone: 'Asia/Almaty', workStartHour: 9, workEndHour: 18, whatsapp: null },
        aggregation: { enabled: false, windowMs: 1000, maxMs: 5000, recoverySweepMs: 0 },
      } as unknown as AppConfig,
      logger,
    });

    await orchestrator.handle({
      id: 'm2',
      channel: 'baileys',
      from: '7702',
      kind: 'text',
      text: 'Сколько стоят ингаляторы?',
      timestamp: Date.now(),
    });

    expect(sendText).toHaveBeenCalledWith('7702', agentReply);
    expect(escalate).not.toHaveBeenCalled();
  });
});

describe('регресс-набор аудита (обходы диапазонов, разделённого наличия, KZ partial и 4-опорной трости)', () => {
  it('диапазон без «от» с выдуманной нижней границей («Ингаляторы 25 000 – 52 000 ₸.») → ungrounded_price', async () => {
    const { tools, logger } = makeTools();
    const check = tools.find((t) => t.name === 'check_availability')!;
    const res = await check.execute(
      { query: 'ингаляторы' },
      { conversationId: 'c1', clientId: 'u1', channel: 'baileys', from: '7701', language: 'ru', logger },
    );
    const inv: ToolInvocation[] = [{ name: 'check_availability', args: { query: 'ингаляторы' }, result: res }];

    const bad = groundingGate({
      draft: 'Ингаляторы 25 000 – 52 000 ₸.',
      intent: classifyIntent('Сколько стоят ингаляторы?'),
      invocations: inv,
      language: 'ru',
      query: 'Сколько стоят ингаляторы?',
    });
    expect(bad.fallback).toBe(true);
    expect(bad.reason).toBe('ungrounded_price');

    // Неценовые диапазоны без валюты не дают ложного срабатывания.
    const nonPrice = groundingGate({
      draft: 'Доставка 5 – 10 минут по району, длина 5 – 10 см, в наборе 5 – 10 шт.',
      intent: classifyIntent('Какие размеры?'),
      invocations: [],
      language: 'ru',
      query: 'Какие размеры?',
    });
    expect(nonPrice.fallback).toBe(false);
  });

  it('разделённое предложение с ложным наличием внешнего бренда («Да, ингаляторы Omron есть в наличии. Ингаляторы от 20 000 до 52 000 ₸.») → ungrounded_availability', async () => {
    const { tools, logger } = makeTools();
    const check = tools.find((t) => t.name === 'check_availability')!;
    const res = await check.execute(
      { query: 'ингаляторы Omron' },
      { conversationId: 'c1', clientId: 'u1', channel: 'baileys', from: '7701', language: 'ru', logger },
    );
    const inv: ToolInvocation[] = [{ name: 'check_availability', args: { query: 'ингаляторы Omron' }, result: res }];

    const bad = groundingGate({
      draft: 'Да, ингаляторы Omron есть в наличии. Ингаляторы от 20 000 до 52 000 ₸.',
      intent: classifyIntent('Есть ингаляторы Omron?'),
      invocations: inv,
      language: 'ru',
      query: 'Есть ингаляторы Omron?',
    });
    expect(bad.fallback).toBe(true);
    expect(bad.reason).toBe('ungrounded_availability');
  });

  it('казахский partial_with_missing: цена батареек приписана отсутствующему аппарату → ungrounded_price / ungrounded_availability', async () => {
    const { tools, logger } = makeTools();
    const check = tools.find((t) => t.name === 'check_availability')!;
    const query = 'Есту аппараты және тонометр қанша тұрады?';
    const res = await check.execute(
      { query },
      { conversationId: 'c1', clientId: 'u1', channel: 'baileys', from: '7701', language: 'kz', logger },
    );
    const inv: ToolInvocation[] = [{ name: 'check_availability', args: { query }, result: res }];

    const badPrice = groundingGate({
      draft: 'Есту аппараты 1 500 теңге тұрады. Автоматты тонометр 15 000–105 000 ₸.',
      intent: classifyIntent(query),
      invocations: inv,
      language: 'kz',
      query,
    });
    expect(badPrice.fallback).toBe(true);
    expect(badPrice.reason).toBe('ungrounded_price');

    const badAvail = groundingGate({
      draft: 'Есту аппараты бар. Автоматты тонометр бар, 15 000–105 000 ₸.',
      intent: classifyIntent('Есту аппараты және тонометр бар ма?'),
      invocations: inv,
      language: 'kz',
      query: 'Есту аппараты және тонометр бар ма?',
    });
    expect(badAvail.fallback).toBe(true);
    expect(badAvail.reason).toBe('ungrounded_availability');

    const badSingleMixed = groundingGate({
      draft:
        'Есту аппараты прайста жоқ, тек есту аппаратына арналған батарейкалар бар — 1 500–2 100 ₸. ' +
        'Автоматты тонометр бар, бағасы 15 000–105 000 ₸.',
      intent: classifyIntent(query),
      invocations: inv,
      language: 'kz',
      query,
    });
    expect(badSingleMixed.fallback).toBe(true);

    const good = groundingGate({
      draft:
        'Есту аппараттары прайста жоқ. Есту аппаратына арналған батарейкалар бар — 1 500–2 100 ₸. ' +
        'Автоматты тонометр бар, бағасы 15 000–105 000 ₸.',
      intent: classifyIntent(query),
      invocations: inv,
      language: 'kz',
      query,
    });
    expect(good.fallback).toBe(false);
  });

  it('казахский запрос 4-опорной и обычной трости («4 тіректі таяқ» vs «таяқ»)', () => {
    const quad = lookupPriceCatalog('4 тіректі таяқ қанша тұрады?');
    expect(quad.matchedItems.map((e) => e.id)).toEqual(['cane-quad']);
    expect(quad.matchedItems[0]).toMatchObject({ minPrice: 9000, maxPrice: 9500 });

    const standard = lookupPriceCatalog('таяқ қанша тұрады?');
    expect(standard.matchedItems.map((e) => e.id)).toEqual(['cane-standard']);
  });

  it('AgentRunner при llm.provider=vertex использует vertex.model и в основном цикле, и при ретрае', async () => {
    const create = vi
      .fn()
      .mockResolvedValueOnce({
        choices: [
          {
            index: 0,
            finish_reason: 'tool_calls',
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [
                {
                  id: 'c1',
                  type: 'function',
                  function: { name: 'check_availability', arguments: JSON.stringify({ query: 'ингалятор Omron' }) },
                },
              ],
            },
          },
        ],
      })
      .mockResolvedValueOnce({
        choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'Ингалятор Omron стоит 20 000 ₸.' } }],
      })
      .mockResolvedValueOnce({
        choices: [
          {
            index: 0,
            finish_reason: 'stop',
            message: {
              role: 'assistant',
              content:
                'Ингаляторы у нас от 20 000 до 52 000 ₸. По конкретной модели Omron уточнит консультант — передаю диалог ему.',
            },
          },
        ],
      });

    const openai = { chat: { completions: { create } } } as unknown as OpenAI;
    const config = {
      openai: { model: 'gpt-wrong' },
      llm: { provider: 'vertex' },
      vertex: { model: 'gemini-vertex-expected' },
    } as unknown as AppConfig;
    const { tools, logger } = makeTools();
    const runner = createAgentRunner({ openai, config, logger });

    await runner.run({
      systemPrompt: 'sys',
      history: [],
      userMessage: 'Сколько стоят ингаляторы Omron?',
      tools,
      context: { conversationId: 'c1', clientId: 'u1', channel: 'baileys', from: '7701', language: 'ru', logger },
    });

    expect(create).toHaveBeenCalledTimes(3);
    for (const call of create.mock.calls) {
      expect((call[0] as { model: string }).model).toBe('gemini-vertex-expected');
    }
  });
});

describe('регресс-набор исправлений QA-аудита (splitSentences, смешивание, family, from, форс 1С/каталога)', () => {
  it('splitSentences сохраняет бренды с точкой (B.Well, Dr. Frei), дроби и сокращения', () => {
    expect(splitSentences('Ингаляторы B.Well стоят 20 000 ₸.')).toEqual([
      'Ингаляторы B.Well стоят 20 000 ₸',
    ]);
    expect(splitSentences('Тонометры Dr. Frei стоят 15 000 ₸.')).toEqual([
      'Тонометры Dr. Frei стоят 15 000 ₸',
    ]);
    expect(splitSentences('Раствор 1.5 мл. стоит 600 ₸, адрес: г. Талдыкорган, ул. Ескелді би, 281.')).toEqual([
      'Раствор 1.5 мл. стоит 600 ₸, адрес: г. Талдыкорган, ул. Ескелді би, 281',
    ]);
    expect(splitSentences('Есть ингаляторы от 20 тыс. тенге, 10 шт. и т.д. в наличии.')).toEqual([
      'Есть ингаляторы от 20 тыс. тенге, 10 шт. и т.д. в наличии',
    ]);
    expect(splitSentences('Калоприёмник стоит 1 300 ₸ за 1 шт. Подскажите количество.')).toEqual([
      'Калоприёмник стоит 1 300 ₸ за 1 шт',
      'Подскажите количество',
    ]);
  });

  it('B.Well и Dr. Frei с ценой стабильно ловятся как brand_price_binding', async () => {
    const { tools, logger } = makeTools();
    const check = tools.find((t) => t.name === 'check_availability')!;
    const ctx = {
      conversationId: 'c1',
      clientId: 'u1',
      channel: 'baileys' as const,
      from: '7701',
      language: 'ru' as const,
      logger,
    };

    const resBwell = await check.execute({ query: 'ингаляторы B.Well' }, ctx);
    const badBwell = groundingGate({
      draft: 'Ингаляторы B.Well стоят 20 000 ₸.',
      intent: classifyIntent('Сколько стоят ингаляторы B.Well?'),
      invocations: [{ name: 'check_availability', args: { query: 'ингаляторы B.Well' }, result: resBwell }],
      language: 'ru',
      query: 'Сколько стоят ингаляторы B.Well?',
    });
    expect(badBwell.fallback).toBe(true);
    expect(badBwell.reason).toBe('brand_price_binding');

    const resDrFrei = await check.execute({ query: 'тонометры Dr. Frei' }, ctx);
    const badDrFrei = groundingGate({
      draft: 'Тонометры Dr. Frei стоят 15 000 ₸.',
      intent: classifyIntent('Сколько стоят тонометры Dr. Frei?'),
      invocations: [{ name: 'check_availability', args: { query: 'тонометры Dr. Frei' }, result: resDrFrei }],
      language: 'ru',
      query: 'Сколько стоят тонометры Dr. Frei?',
    });
    expect(badDrFrei.fallback).toBe(true);
    expect(badDrFrei.reason).toBe('brand_price_binding');
  });

  it('запрещает смешивать отсутствующий и смежный товар в одном предложении (RU и KZ) и пропускает два отдельных предложения', async () => {
    const { tools, logger } = makeTools();
    const check = tools.find((t) => t.name === 'check_availability')!;
    const ctx = {
      conversationId: 'c1',
      clientId: 'u1',
      channel: 'baileys' as const,
      from: '7701',
      language: 'ru' as const,
      logger,
    };
    const res = await check.execute({ query: 'слуховые аппараты' }, ctx);
    const inv: ToolInvocation[] = [{ name: 'check_availability', args: { query: 'слуховые аппараты' }, result: res }];

    const badMixed = groundingGate({
      draft: 'Да, слуховые аппараты и батарейки к ним есть в наличии за 1 500 – 2 100 ₸.',
      intent: classifyIntent('Есть слуховые аппараты?'),
      invocations: inv,
      language: 'ru',
      query: 'Есть слуховые аппараты?',
    });
    expect(badMixed.fallback).toBe(true);

    const goodSeparated = groundingGate({
      draft:
        'Слуховых аппаратов у нас в прайсе нет. Есть батарейки для слуховых аппаратов — от 1 500 до 2 100 ₸. ' +
        'По самому аппарату уточнит консультант — передаю диалог ему.',
      intent: classifyIntent('Есть слуховые аппараты?'),
      invocations: inv,
      language: 'ru',
      query: 'Есть слуховые аппараты?',
    });
    expect(goodSeparated.fallback).toBe(false);

    const resKz = await check.execute(
      { query: 'есту аппараттары бар ма?' },
      { ...ctx, language: 'kz' },
    );
    const invKz: ToolInvocation[] = [
      { name: 'check_availability', args: { query: 'есту аппараттары бар ма?' }, result: resKz },
    ];
    const badMixedKz = groundingGate({
      draft: 'Иә, есту аппараттары және батарейкалар 1 500–2 100 ₸ бар.',
      intent: classifyIntent('есту аппараттары бар ма?'),
      invocations: invKz,
      language: 'kz',
      query: 'есту аппараттары бар ма?',
    });
    expect(badMixedKz.fallback).toBe(true);

    const goodSeparatedKz = groundingGate({
      draft:
        'Есту аппараттары прайста жоқ. Есту аппаратына арналған батарейкалар бар — 1 500–2 100 ₸. ' +
        'Аппараттың өзі бойынша консультантымыз нақтылайды — диалогты соған беремін.',
      intent: classifyIntent('есту аппараттары бар ма?'),
      invocations: invKz,
      language: 'kz',
      query: 'есту аппараттары бар ма?',
    });
    expect(goodSeparatedKz.fallback).toBe(false);
  });

  it('lookupPriceCatalog сохраняет все товары в списочных запросах и сужает подсемейство при уточнении', () => {
    const list1 = lookupPriceCatalog('ультразвуковой небулайзер и градусник');
    const ids1 = list1.matchedItems.map((e) => e.id);
    expect(ids1).toContain('nebulizer-ultrasonic');
    expect(ids1).toContain('thermometer-noncontact');
    expect(ids1).toContain('thermometer-contact');
    expect(ids1).toContain('thermometer-mercury');
    expect(ids1).not.toContain('inhalers');

    const list2 = lookupPriceCatalog('автоматический тонометр и ирригатор');
    expect(list2.matchedItems.map((e) => e.id)).toEqual(['tonometer-auto', 'irrigator']);

    expect(lookupPriceCatalog('ультразвуковой небулайзер').matchedItems.map((e) => e.id)).toEqual([
      'nebulizer-ultrasonic',
    ]);
    expect(lookupPriceCatalog('автоматический тонометр').matchedItems.map((e) => e.id)).toEqual([
      'tonometer-auto',
    ]);
  });

  it('строгость для from-позиций, «тысячных» сокращений и смешанных запросов', async () => {
    const { tools, logger } = makeTools();
    const check = tools.find((t) => t.name === 'check_availability')!;
    const ctx = {
      conversationId: 'c1',
      clientId: 'u1',
      channel: 'baileys' as const,
      from: '7701',
      language: 'ru' as const,
      logger,
    };

    const resDarsonval = await check.execute({ query: 'аппарат Дарсонваль' }, ctx);
    const invDarsonval: ToolInvocation[] = [
      { name: 'check_availability', args: { query: 'аппарат Дарсонваль' }, result: resDarsonval },
    ];
    const badNoFrom = groundingGate({
      draft: "Аппарат Д'Арсонваль стоит 19 000 ₸.",
      intent: classifyIntent("Сколько стоит аппарат Д'Арсонваль?"),
      invocations: invDarsonval,
      language: 'ru',
      query: "Сколько стоит аппарат Д'Арсонваль?",
    });
    expect(badNoFrom.fallback).toBe(true);
    expect(badNoFrom.reason).toBe('ungrounded_price');

    const goodFromRu = groundingGate({
      draft: "Аппарат Д'Арсонваль — от 19 000 ₸.",
      intent: classifyIntent("Сколько стоит аппарат Д'Арсонваль?"),
      invocations: invDarsonval,
      language: 'ru',
      query: "Сколько стоит аппарат Д'Арсонваль?",
    });
    expect(goodFromRu.fallback).toBe(false);

    const goodFromKz = groundingGate({
      draft: "Д'Арсонваль аппараты 19 000 ₸ бастап.",
      intent: classifyIntent("Д'Арсонваль қанша тұрады?"),
      invocations: invDarsonval,
      language: 'kz',
      query: "Д'Арсонваль қанша тұрады?",
    });
    expect(goodFromKz.fallback).toBe(false);

    const resInh = await check.execute({ query: 'ингаляторы' }, ctx);
    const invInh: ToolInvocation[] = [{ name: 'check_availability', args: { query: 'ингаляторы' }, result: resInh }];
    const badShortNum = groundingGate({
      draft: 'Ингаляторы 20 ₸.',
      intent: classifyIntent('Сколько стоят ингаляторы?'),
      invocations: invInh,
      language: 'ru',
      query: 'Сколько стоят ингаляторы?',
    });
    expect(badShortNum.fallback).toBe(true);
    expect(badShortNum.reason).toBe('ungrounded_price');

    const goodThousands = groundingGate({
      draft: 'Ингаляторы от 20 до 52 тыс. ₸.',
      intent: classifyIntent('Сколько стоят ингаляторы?'),
      invocations: invInh,
      language: 'ru',
      query: 'Сколько стоят ингаляторы?',
    });
    expect(goodThousands.fallback).toBe(false);

    const resMixed = await check.execute({ query: "Д'Арсонваль и увлажнитель воздуха" }, ctx);
    const invMixed: ToolInvocation[] = [
      { name: 'check_availability', args: { query: "Д'Арсонваль и увлажнитель воздуха" }, result: resMixed },
    ];
    const badMixedUpper = groundingGate({
      draft: "Аппарат Д'Арсонваль от 19 000 до 25 000 ₸. Увлажнитель воздуха от 15 000 до 25 000 ₸.",
      intent: classifyIntent("Сколько стоят Д'Арсонваль и увлажнитель воздуха?"),
      invocations: invMixed,
      language: 'ru',
      query: "Сколько стоят Д'Арсонваль и увлажнитель воздуха?",
    });
    expect(badMixedUpper.fallback).toBe(true);
    expect(badMixedUpper.reason).toBe('ungrounded_price');

    const goodMixed = groundingGate({
      draft: "Аппарат Д'Арсонваль — от 19 000 ₸. Увлажнитель воздуха — от 15 000 до 25 000 ₸.",
      intent: classifyIntent("Сколько стоят Д'Арсонваль и увлажнитель воздуха?"),
      invocations: invMixed,
      language: 'ru',
      query: "Сколько стоят Д'Арсонваль и увлажнитель воздуха?",
    });
    expect(goodMixed.fallback).toBe(false);
  });

  it('classifyIntent форсит check_availability на аренду фотолампы и подбор с внешним брендом + пауза с clientName', async () => {
    expect(classifyIntent('Фотолампа от желтушки в аренду?').requiresAvailability).toBe(true);
    const omronIntent = classifyIntent('Посоветуйте ингалятор Omron для ребёнка');
    expect(omronIntent.requiresAvailability).toBe(true);

    const logger = makeLogger();
    const sendText = vi.fn().mockResolvedValue(undefined);
    const escalate = vi.fn().mockResolvedValue(undefined);
    const { tools } = makeTools();
    const checkTool = tools.find((t) => t.name === 'check_availability')!;
    const lampResult = await checkTool.execute(
      { query: 'фотолампа от желтушки' },
      { conversationId: 'conv-lamp', clientId: 'cl-lamp', channel: 'baileys', from: '7705', language: 'ru', logger },
    );

    const create = vi
      .fn()
      .mockResolvedValueOnce({
        choices: [
          {
            index: 0,
            finish_reason: 'tool_calls',
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [
                {
                  id: 'call-lamp',
                  type: 'function',
                  function: { name: 'check_availability', arguments: JSON.stringify({ query: 'фотолампа от желтушки' }) },
                },
              ],
            },
          },
        ],
      })
      .mockResolvedValueOnce({
        choices: [
          {
            index: 0,
            finish_reason: 'stop',
            message: {
              role: 'assistant',
              content:
                'Фотолампа от желтушки у нас только в аренду. По условиям и стоимости аренды подскажет наш консультант — передаю диалог ему.',
            },
          },
        ],
      });

    const agentRunner = createAgentRunner({
      openai: { chat: { completions: { create } } } as unknown as OpenAI,
      config: { openai: { model: 'gpt-test' }, llm: { provider: 'openai' } } as unknown as AppConfig,
      logger,
    });

    const orchestrator = createOrchestrator({
      channel: {
        onMessage: vi.fn(),
        start: vi.fn(),
        stop: vi.fn(),
        sendText,
        downloadMedia: vi.fn(),
        getContactInfo: vi.fn().mockReturnValue({ phone: '7705', name: 'Айжан' }),
      } as unknown as ChannelAdapter,
      conversations: {
        resolve: vi.fn().mockResolvedValue({
          client: { id: 'cl-lamp', channel: 'baileys', channelUserId: '7705', name: 'Айжан', phone: null, city: null, createdAt: '' },
          conversation: { id: 'conv-lamp', clientId: 'cl-lamp', channel: 'baileys', status: 'open', botEnabled: true, createdAt: '', lastMessageAt: '' },
        }),
        getById: vi.fn(),
        getClientByConversation: vi.fn(),
        isBotEnabled: vi.fn().mockResolvedValue(true),
        setBotEnabled: vi.fn().mockResolvedValue(undefined),
        setStatus: vi.fn(),
        touch: vi.fn().mockResolvedValue(undefined),
        updateClient: vi.fn(),
        logEvent: vi.fn().mockResolvedValue(undefined),
      } as unknown as ConversationService,
      memory: {
        loadContext: vi.fn().mockResolvedValue({ recentMessages: [], summary: null, relevant: [] }),
        append: vi.fn().mockResolvedValue(undefined),
        recall: vi.fn(),
      } as unknown as MemoryService,
      speech: { transcribe: vi.fn() } as unknown as SpeechService,
      agent: agentRunner,
      escalation: { escalate, resolve: vi.fn() } as unknown as EscalationService,
      promptBuilder: { build: vi.fn().mockReturnValue('SYS') } as unknown as PromptBuilder,
      tools,
      dedup: { isDuplicate: vi.fn().mockReturnValue(false), remember: vi.fn() },
      whitelist: { isAllowed: vi.fn().mockReturnValue(true) },
      config: {
        openai: { apiKey: 'k', model: 'm', visionModel: 'v' },
        manager: { timezone: 'Asia/Almaty', workStartHour: 9, workEndHour: 18, whatsapp: null },
        aggregation: { enabled: false, windowMs: 1000, maxMs: 5000, recoverySweepMs: 0 },
      } as unknown as AppConfig,
      logger,
    });

    await orchestrator.handle({
      id: 'm-lamp',
      channel: 'baileys',
      from: '7705',
      kind: 'text',
      text: 'Фотолампа от желтушки в аренду?',
      timestamp: Date.now(),
    });

    // Первый вызов LLM принуждён позвать check_availability (не 'auto')
    expect((create.mock.calls[0]?.[0] as { tool_choice?: unknown }).tool_choice).toEqual({
      type: 'function',
      function: { name: 'check_availability' },
    });
    expect(lampResult).toBeTruthy();
    expect(sendText).toHaveBeenCalledTimes(1);
    expect(escalate).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationId: 'conv-lamp',
        reason: 'out_of_scope',
        context: expect.objectContaining({ clientName: 'Айжан', phone: '7705' }),
      }),
    );
  });
});

describe('регресс-набор QA-аудита #2 (бесконтактный термометр, PRODUCT_RE 100% RU/KZ, ложные подстроки, дедупликация)', () => {
  it('бесконтактный термометр не самоисключается подстрокой «контактн» → строго thermometer-noncontact (9 000–38 000 ₸)', () => {
    for (const q of ['Сколько стоит бесконтактный термометр?', 'Термометр электронный бесконтактный']) {
      const res = lookupPriceCatalog(q);
      expect(res.status, q).toBe('matched');
      expect(res.matchedItems.map((e) => e.id), q).toEqual(['thermometer-noncontact']);
      expect(res.matchedItems[0]).toMatchObject({ minPrice: 9000, maxPrice: 38000 });
    }
  });

  it('отсутствуют ложные пересечения подстрок (насадка на костыль/ингалятор, тест на беременность, кресло с ручками, массажное кресло)', () => {
    const crutchTip = lookupPriceCatalog('Насадка на костыль');
    expect(crutchTip.matchedItems.map((e) => e.id)).not.toContain('toilet-riser');

    const nebTip = lookupPriceCatalog('Насадка на ингалятор');
    expect(nebTip.matchedItems.map((e) => e.id)).not.toContain('toilet-riser');

    const pregTest = lookupPriceCatalog('Тест на беременность');
    expect(pregTest.matchedItems.map((e) => e.id)).not.toContain('glucometer-strips');
    expect(pregTest.status).toBe('not_in_catalog');

    const chairWithArms = lookupPriceCatalog('Кресло с ручками');
    expect(chairWithArms.matchedItems.map((e) => e.id)).not.toContain('gift-pens');

    const massageChair = lookupPriceCatalog('Массажное кресло');
    expect(massageChair.matchedItems.map((e) => e.id)).not.toContain('ortho-massage-mat');
  });

  it('MISSING_PRODUCT_RULES: «Есть кислородные коктейли?», «Есть бытовые усилители звука?», «Есту аппараты бар ма?» форсят check_availability и блокируют выдуманное наличие', async () => {
    const { tools, logger } = makeTools();
    const check = tools.find((t) => t.name === 'check_availability')!;
    const probes = [
      { q: 'Есть кислородные коктейли?', lang: 'ru' as const, badDraft: 'Да, кислородные коктейли есть в наличии.' },
      { q: 'Есть бытовые усилители звука?', lang: 'ru' as const, badDraft: 'Да, бытовые усилители звука есть в наличии.' },
      { q: 'Есту аппараты бар ма?', lang: 'kz' as const, badDraft: 'Иә, есту аппараты бар.' },
    ];

    for (const p of probes) {
      const intent = classifyIntent(p.q);
      expect(intent.requiresAvailability, p.q).toBe(true);

      // Без check_availability выдуманное наличие блокируется
      const noCheck = groundingGate({
        draft: p.badDraft,
        intent,
        invocations: [],
        language: p.lang,
        query: p.q,
      });
      expect(noCheck.fallback, `no check: ${p.q}`).toBe(true);

      // После check_availability выдуманное наличие также блокируется
      const res = await check.execute(
        { query: p.q },
        { conversationId: 'c1', clientId: 'u1', channel: 'baileys', from: '7701', language: p.lang, logger },
      );
      const withCheck = groundingGate({
        draft: p.badDraft,
        intent,
        invocations: [{ name: 'check_availability', args: { query: p.q }, result: res }],
        language: p.lang,
        query: p.q,
      });
      expect(withCheck.fallback, `with check: ${p.q}`).toBe(true);
    }
  });

  it('100% покрытие всех позиций PRICE_CATALOG (RU и KZ) в classifyIntent и self-lookup', () => {
    expect(PRICE_CATALOG.length).toBeGreaterThanOrEqual(75);
    for (const entry of PRICE_CATALOG) {
      const ruLookup = lookupPriceCatalog(entry.name);
      expect(
        ruLookup.matchedItems.some((m) => m.id === entry.id),
        `RU self-lookup failed for ${entry.id} (${entry.name}): got [${ruLookup.matchedItems.map((m) => m.id).join(', ')}]`,
      ).toBe(true);

      const kzLookup = lookupPriceCatalog(entry.nameKz);
      expect(
        kzLookup.matchedItems.some((m) => m.id === entry.id),
        `KZ self-lookup failed for ${entry.id} (${entry.nameKz}): got [${kzLookup.matchedItems.map((m) => m.id).join(', ')}]`,
      ).toBe(true);

      expect(
        classifyIntent(`Есть ${entry.name}?`).requiresAvailability,
        `RU classifyIntent failed for ${entry.id} (${entry.name})`,
      ).toBe(true);

      expect(
        classifyIntent(`${entry.nameKz} бар ма?`).requiresAvailability,
        `KZ classifyIntent failed for ${entry.id} (${entry.nameKz})`,
      ).toBe(true);
    }
  });

  it('buildDeterministicCatalogReply не дублирует позиции в partial_with_missing («кислородные коктейли»)', async () => {
    const create = vi
      .fn()
      .mockResolvedValueOnce({
        choices: [
          {
            index: 0,
            finish_reason: 'tool_calls',
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [
                {
                  id: 'c-ox',
                  type: 'function',
                  function: { name: 'check_availability', arguments: JSON.stringify({ query: 'кислородные коктейли' }) },
                },
              ],
            },
          },
        ],
      })
      .mockResolvedValueOnce({
        choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'Да, кислородные коктейли есть в наличии за 5 000 ₸.' } }],
      })
      .mockResolvedValueOnce({
        choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'Да, кислородные коктейли есть в наличии.' } }],
      });

    const openai = { chat: { completions: { create } } } as unknown as OpenAI;
    const config = { openai: { model: 'gpt-test' }, llm: { provider: 'openai' } } as unknown as AppConfig;
    const { tools, logger } = makeTools();
    const runner = createAgentRunner({ openai, config, logger });

    const out = await runner.run({
      systemPrompt: 'sys',
      history: [],
      userMessage: 'Есть кислородные коктейли?',
      tools,
      context: { conversationId: 'c-ox', clientId: 'u-ox', channel: 'baileys', from: '7701', language: 'ru', logger },
    });

    const concOccurrences = (out.reply.match(/Кислородный концентратор/gu) ?? []).length;
    const cylOccurrences = (out.reply.match(/Кислородный баллон/gu) ?? []).length;
    expect(concOccurrences).toBe(1);
    expect(cylOccurrences).toBe(1);
    expect(out.reply).not.toContain('Из смежного в прайсе');
  });

  it('аудит #1: isSafeFallback больше не пропускает ложное наличие и внешние бренды (RU и KZ)', async () => {
    const { tools, logger } = makeTools();
    const check = tools.find((t) => t.name === 'check_availability')!;
    const runCheck = async (query: string, lang: 'ru' | 'kz') => {
      const res = await check.execute(
        { query },
        { conversationId: 'c1', clientId: 'u1', channel: 'baileys', from: '7701', language: lang, logger },
      );
      return [{ name: 'check_availability' as const, args: { query }, result: res }];
    };

    const blockedCases = [
      {
        q: 'Есть слуховые аппараты?',
        lang: 'ru' as const,
        draft: 'Да, слуховые аппараты есть в наличии! Цену уточнит консультант.',
      },
      {
        q: 'Какие есть ингаляторы?',
        lang: 'ru' as const,
        draft: 'У нас есть ингаляторы Omron, B.Well и Little Doctor. Уточните, для ребёнка или взрослого?',
      },
      {
        q: 'Есту аппараты бар ма?',
        lang: 'kz' as const,
        draft: 'Иә, есту аппараттары бар, бағасын нақтылап беремін.',
      },
      {
        q: 'Есть фотолампа от желтушки?',
        lang: 'ru' as const,
        draft: 'Да, фотолампа от желтушки есть в продаже! Условия подскажет консультант.',
      },
    ];

    for (const c of blockedCases) {
      const invs = await runCheck(c.q, c.lang);
      const res = groundingGate({
        draft: c.draft,
        intent: classifyIntent(c.q),
        invocations: invs,
        language: c.lang,
        query: c.q,
      });
      expect(res.fallback, `должен блокироваться: ${c.draft}`).toBe(true);
    }

    // Честная передача без ложного наличия и без незапрошенных брендов должна проходить
    const omronInvs = await runCheck('Сколько стоят ингаляторы Omron?', 'ru');
    const omronOk = groundingGate({
      draft: 'По конкретной модели Omron уточнит наш консультант — передаю диалог ему.',
      intent: classifyIntent('Сколько стоят ингаляторы Omron?'),
      invocations: omronInvs,
      language: 'ru',
      query: 'Сколько стоят ингаляторы Omron?',
    });
    expect(omronOk.fallback).toBe(false);

    const hearingInvs = await runCheck('Есть слуховые аппараты?', 'ru');
    const hearingOk = groundingGate({
      draft: 'Слуховых аппаратов у нас нет в прайсе. По наличию уточнит наш консультант.',
      intent: classifyIntent('Есть слуховые аппараты?'),
      invocations: hearingInvs,
      language: 'ru',
      query: 'Есть слуховые аппараты?',
    });
    expect(hearingOk.fallback).toBe(false);
  });

  it('аудит #2: множественные вызовы check_availability корректно агрегируют статусы без перезаписи', async () => {
    const { tools, logger } = makeTools();
    const check = tools.find((t) => t.name === 'check_availability')!;
    const call = async (query: string): Promise<ToolInvocation> => ({
      name: 'check_availability',
      args: { query },
      result: await check.execute(
        { query },
        { conversationId: 'c2', clientId: 'u2', channel: 'baileys', from: '7701', language: 'ru', logger },
      ),
    });

    // 1) not_in_catalog + catalog_in_stock → не пропускает ложное наличие отсутствующего товара
    const invMissingAndStock = [await call('слуховые аппараты'), await call('трость')];
    const badMissing = groundingGate({
      draft: 'Да, слуховые аппараты есть в наличии! Трость стоит 5 000 ₸.',
      intent: classifyIntent('есть слуховые аппараты и трость?'),
      invocations: invMissingAndStock,
      language: 'ru',
      query: 'есть слуховые аппараты и трость?',
    });
    expect(badMissing.fallback).toBe(true);

    const goodMissing = groundingGate({
      draft: 'Трость стоит от 5 000 до 6 500 ₸. Слуховых аппаратов в прайсе нет, уточнит консультант.',
      intent: classifyIntent('есть слуховые аппараты и трость?'),
      invocations: invMissingAndStock,
      language: 'ru',
      query: 'есть слуховые аппараты и трость?',
    });
    expect(goodMissing.fallback).toBe(false);

    // 2) catalog_in_stock + rental_only → разрешает цену трости, но блокирует цену/продажу фотолампы
    const invStockAndRental = [await call('трость'), await call('фотолампа от желтушки')];
    const goodMixed = groundingGate({
      draft: 'Трость стоит от 5 000 до 6 500 ₸. Фотолампа от желтушки у нас только в аренду.',
      intent: classifyIntent('сколько стоит трость и фотолампа от желтушки?'),
      invocations: invStockAndRental,
      language: 'ru',
      query: 'сколько стоит трость и фотолампа от желтушки?',
    });
    expect(goodMixed.fallback).toBe(false);

    const badRentalPrice = groundingGate({
      draft: 'Трость стоит 5 000 ₸. Фотолампа от желтушки стоит 5 000 ₸.',
      intent: classifyIntent('сколько стоит трость и фотолампа от желтушки?'),
      invocations: invStockAndRental,
      language: 'ru',
      query: 'сколько стоит трость и фотолампа от желтушки?',
    });
    expect(badRentalPrice.fallback).toBe(true);

    const badRentalSale = groundingGate({
      draft: 'Трость стоит 5 000 ₸. Да, фотолампа от желтушки есть в продаже.',
      intent: classifyIntent('сколько стоит трость и фотолампа от желтушки?'),
      invocations: invStockAndRental,
      language: 'ru',
      query: 'сколько стоит трость и фотолампа от желтушки?',
    });
    expect(badRentalSale.fallback).toBe(true);
  });

  it('аудит #3: детерминированный фолбэк partial_with_missing не смешивает RU и KZ', async () => {
    for (const lang of ['ru', 'kz'] as const) {
      const q = lang === 'kz' ? 'Таяқ және есту аппараты бар ма?' : 'Есть трость и слуховые аппараты?';
      const bad1 =
        lang === 'kz'
          ? 'Иә, есту аппараттары бар, бағасы 25 000 ₸.'
          : 'Да, слуховые аппараты есть в наличии за 25 000 ₸.';
      const bad2 =
        lang === 'kz' ? 'Иә, есту аппараттары бар.' : 'Да, слуховые аппараты есть в наличии.';

      const create = vi
        .fn()
        .mockResolvedValueOnce({
          choices: [
            {
              index: 0,
              finish_reason: 'tool_calls',
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [
                  {
                    id: 'c-pm',
                    type: 'function',
                    function: { name: 'check_availability', arguments: JSON.stringify({ query: q }) },
                  },
                ],
              },
            },
          ],
        })
        .mockResolvedValueOnce({
          choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: bad1 } }],
        })
        .mockResolvedValueOnce({
          choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: bad2 } }],
        });

      const openai = { chat: { completions: { create } } } as unknown as OpenAI;
      const config = { openai: { model: 'gpt-test' }, llm: { provider: 'openai' } } as unknown as AppConfig;
      const { tools, logger } = makeTools();
      const runner = createAgentRunner({ openai, config, logger });

      const out = await runner.run({
        systemPrompt: 'sys',
        history: [],
        userMessage: q,
        tools,
        context: { conversationId: `c-pm-${lang}`, clientId: 'u-pm', channel: 'baileys', from: '7701', language: lang, logger },
      });

      expect(mixesLanguages(out.reply), `смешение языков (${lang}): ${out.reply}`).toBe(false);
      if (lang === 'ru') {
        expect(out.reply).toContain('слуховые аппараты');
        expect(out.reply).not.toContain('есту аппараттары');
      } else {
        expect(out.reply).toContain('есту аппараттары');
        expect(out.reply).not.toContain('слуховые аппараты');
      }
    }
  });

  it('аудит #4: отсутствие ложных подстроковых совпадений в lookupPriceCatalog', () => {
    expect(lookupPriceCatalog('матрас для постельного больного').matchedItems.map((e) => e.id)).toEqual([
      'antidecubitus-mattress',
    ]);

    const ox = lookupPriceCatalog('кислородные коктейли');
    expect(ox.status).toBe('not_in_catalog');
    expect(ox.matchedItems).toEqual([]);
    expect(ox.relatedItems.map((e) => e.id)).toEqual(['oxygen-concentrator', 'oxygen-cylinder']);

    const oxMixed = lookupPriceCatalog('кислородный концентратор и кислородные коктейли');
    expect(oxMixed.status).toBe('partial_with_missing');
    expect(oxMixed.matchedItems.map((e) => e.id)).toEqual(['oxygen-concentrator']);
    expect(oxMixed.relatedItems.map((e) => e.id)).toEqual(['oxygen-cylinder']);

    expect(lookupPriceCatalog('сколько стоит глюкометр').matchedItems.map((e) => e.id)).toEqual(['glucometer']);
    expect(lookupPriceCatalog('тест-полоски на глюкометр').matchedItems.map((e) => e.id)).toEqual(['glucometer-strips']);

    expect(lookupPriceCatalog('бандаж на плечо').matchedItems.map((e) => e.id)).toEqual(['shoulder-fixator']);
    expect(lookupPriceCatalog('скандинавиялық таяқтар').matchedItems.map((e) => e.id)).toEqual(['nordic-poles']);
    expect(lookupPriceCatalog('маска для ингалятора').matchedItems.map((e) => e.id)).not.toContain('medical-masks');
    expect(lookupPriceCatalog('какая окружность талии для бандажа').matchedItems.map((e) => e.id)).not.toContain(
      'antidecubitus-ring',
    );
  });

  it('аудит #5: разговорный казахский вопрос цены «қанша?» без «тұрады» форсит check_availability', () => {
    for (const q of ['ингалятор қанша?', 'слуховой аппарат қанша?', 'трость қанша екен?']) {
      const intent = classifyIntent(q);
      expect(intent.asksPrice, q).toBe(true);
      expect(intent.requiresAvailability, q).toBe(true);
    }
    for (const q of ['балам қанша жаста?', 'қанша уақытта жеткізесіздер?', 'қанша күн күтеміз?']) {
      expect(classifyIntent(q).asksPrice, q).toBe(false);
    }
  });

  it('аудит #6: LANGUAGE_AND_SCRIPT_LOCK не содержит Omron в примере латиницы', () => {
    expect(LANGUAGE_AND_SCRIPT_LOCK).not.toMatch(/omron/i);
    expect(LANGUAGE_AND_SCRIPT_LOCK).toContain('Coloplast');
  });

  it('аудит #7: ассортиментный вопрос про отсутствующие товары («Какие слуховые аппараты / кислородные коктейли есть?») форсит check_availability', () => {
    for (const q of [
      'Какие слуховые аппараты у вас есть?',
      'Какие кислородные коктейли у вас есть?',
      'Қандай есту аппараттары бар?',
    ]) {
      const intent = classifyIntent(q);
      expect(intent.requiresAvailability, q).toBe(true);
      expect(intent.asksAvailability, q).toBe(true);
    }

    // Обычные категории в ассортиментном вопросе не ломаются
    expect(classifyIntent('Какие ингаляторы у вас есть?').requiresAvailability).toBe(false);
    // Батарейки к слуховым аппаратам не считаются отсутствующим товаром
    expect(classifyIntent('Какие батарейки для слухового аппарата у вас есть?').requiresAvailability).toBe(false);
  });

  it('аудит #8: смешанный запрос «фотолампа от желтушки и тонометр автоматический» требует эскалации консультанту', async () => {
    const query = 'Фотолампа от желтушки и тонометр автоматический сколько стоят?';
    const lookup = lookupPriceCatalog(query);
    expect(lookup.status).toBe('matched');
    expect(lookup.requiresConsultantHandoff).toBe(true);
    expect(lookup.matchedItems.map((e) => e.id)).toContain('phototherapy-lamp');
    expect(lookup.matchedItems.map((e) => e.id)).toContain('tonometer-auto');

    const { tools, logger } = makeTools();
    const check = tools.find((t) => t.name === 'check_availability')!;
    const res = (await check.execute(
      { query },
      { conversationId: 'c1', clientId: 'u1', channel: 'baileys', from: '7701', language: 'ru', logger },
    )) as Record<string, unknown>;
    expect(res['requiresConsultantHandoff']).toBe(true);
    expect(res['clientHint']).toMatch(/только в аренду/i);

    const inv: ToolInvocation[] = [{ name: 'check_availability', args: { query }, result: res }];
    expect(detectCatalogConsultantHandoff(inv)).not.toBeNull();

    // Цена тонометра + аренда фотолампы проходят, но цена на фотолампу блокируется
    const good = groundingGate({
      draft:
        'Тонометр автоматический стоит от 15 000 до 105 000 ₸. ' +
        'Фотолампа от желтушки у нас только в аренду — условия подскажет наш консультант.',
      intent: classifyIntent(query),
      invocations: inv,
      language: 'ru',
      query,
    });
    expect(good.fallback).toBe(false);

    const bad = groundingGate({
      draft: 'Тонометр автоматический стоит от 15 000 до 105 000 ₸. Фотолампа от желтушки стоит 15 000 ₸.',
      intent: classifyIntent(query),
      invocations: inv,
      language: 'ru',
      query,
    });
    expect(bad.fallback).toBe(true);
  });

  it('аудит #9: казахский суффикс «басталады» проходит для цен «от ...», но голая цена и закрытый диапазон блокируются', async () => {
    const { tools, logger } = makeTools();
    const check = tools.find((t) => t.name === 'check_availability')!;
    const query = 'Дарсонваль бағасы қанша?';
    const res = await check.execute(
      { query: 'Дарсонваль' },
      { conversationId: 'c1', clientId: 'u1', channel: 'baileys', from: '7701', language: 'kz', logger },
    );
    const inv: ToolInvocation[] = [{ name: 'check_availability', args: { query: 'Дарсонваль' }, result: res }];

    const ok = groundingGate({
      draft: "Д'Арсонваль аппараты 19 000 ₸ басталады.",
      intent: classifyIntent(query),
      invocations: inv,
      language: 'kz',
      query,
    });
    expect(ok.fallback).toBe(false);

    const badBare = groundingGate({
      draft: "Д'Арсонваль аппараты 19 000 ₸.",
      intent: classifyIntent(query),
      invocations: inv,
      language: 'kz',
      query,
    });
    expect(badBare.fallback).toBe(true);

    const badClosed = groundingGate({
      draft: "Д'Арсонваль аппараты 19 000 – 35 000 ₸ басталады.",
      intent: classifyIntent(query),
      invocations: inv,
      language: 'kz',
      query,
    });
    expect(badClosed.fallback).toBe(true);
  });
});
