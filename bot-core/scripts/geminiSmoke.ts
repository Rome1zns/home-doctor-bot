// QA: смоук-тест LLM-слоя на Vertex AI (Gemini) ПЕРЕД переключением прода. Ничего не пишет в
// Supabase/1С/каналы — гоняет agent.run с инструментами-заглушками. Секреты не печатает.
//
// Запуск (из каталога bot-core; в .env: LLM_PROVIDER=vertex + GOOGLE_SERVICE_ACCOUNT_JSON):
//   npx tsx scripts/geminiSmoke.ts
//
// Проверки (по ТЗ миграции):
//   1. Авторизация + прямой ping :generateContent.
//   2. Короткий диалог (RU и KZ).
//   3. Длинный диалог (24 хода истории + сводка + релевантные детали).
//   4. Сохранение контекста (вопрос, опирающийся на ранний ход истории).
//   5. Обработка ошибок: несуществующая основная модель → фолбэк на flash; битый ключ → исключение.
//   6. Скорость: латентность каждого вызова.
//   7. Стоимость: суммарные токены → оценка в $ по прайсу Vertex.

import { loadConfig, type AppConfig } from '../src/config/env.js';
import { createLogger, type LogFields } from '../src/config/logger.js';
import { createAgentRunner } from '../src/core/agent.js';
import { createPromptBuilder } from '../src/core/prompt.js';
import { createTokenProvider } from '../src/llm/googleAuth.js';
import { createVertexChatCompletions } from '../src/llm/vertex.js';
import type { LlmClient } from '../src/llm/types.js';
import type { ChatTurn, Tool, ToolContext } from '../src/domain/index.js';

const line = (n = 78): string => '─'.repeat(n);

// ── Прайс Vertex AI, $ за 1M токенов (июль 2026; контекст ≤200k). Обновлять при смене тарифов. ──
const PRICE: Record<string, { input: number; output: number }> = {
  'gemini-2.5-pro': { input: 1.25, output: 10.0 },
  'gemini-2.5-flash': { input: 0.3, output: 2.5 },
};

interface UsageEntry {
  model: string;
  latencyMs: number;
  promptTokens: number;
  outputTokens: number;
  thoughtsTokens: number;
}

/**
 * Логгер, который собирает строки 'llm вызов' адаптера (латентность/токены) и причины
 * срабатывания грунт-гейта (для диагностики «почему ответ заменён на уточнение»).
 */
function makeCapturingLogger(usage: UsageEntry[], gateFallbacks: string[]) {
  return createLogger({
    level: 'info',
    sink: (lineText: string) => {
      try {
        const record = JSON.parse(lineText) as LogFields;
        if (record['msg'] === 'llm вызов') {
          usage.push({
            model: String(record['model']),
            latencyMs: Number(record['latencyMs']),
            promptTokens: Number(record['promptTokens']),
            outputTokens: Number(record['outputTokens']),
            thoughtsTokens: Number(record['thoughtsTokens']),
          });
        }
        if (record['msg'] === 'grounding gate fallback') {
          gateFallbacks.push(String(record['reason'] ?? 'unknown'));
        }
      } catch {
        // не-JSON строка — игнорируем
      }
    },
  });
}

/** Инструменты-заглушки: те же имена/схемы, что в проде, но с фиксированными ответами. */
function makeStubTools(calls: string[]): Tool[] {
  return [
    {
      name: 'knowledge_search',
      description:
        'Поиск по базе знаний о товарах и компании: типы изделий, отличия, факты о компании.',
      parameters: {
        type: 'object',
        properties: { query: { type: 'string', description: 'поисковый запрос' } },
        required: ['query'],
      },
      // Форма результата — как у реального инструмента (её ждёт collectGroundingEvidence).
      execute: (args) => {
        calls.push('knowledge_search');
        return Promise.resolve({
          found: true,
          answer:
            'Тонометры бывают автоматические (на плечо) и полуавтоматические. Для пожилых обычно удобнее автоматический с крупным экраном.',
          kbChunks: [
            'Тонометры бывают автоматические (на плечо) и полуавтоматические. Для пожилых обычно удобнее автоматический с крупным экраном.',
            'Небулайзеры компрессорные подходят для всей семьи; меш-небулайзеры тише и компактнее.',
          ],
          query: String(args['query'] ?? ''),
        });
      },
    },
    {
      name: 'check_availability',
      description: 'Проверить наличие и цену товара по 1С (живые данные).',
      parameters: {
        type: 'object',
        properties: { query: { type: 'string', description: 'название товара' } },
        required: ['query'],
      },
      // Форма результата — как у реального инструмента (её ждёт collectGroundingEvidence).
      execute: (args) => {
        calls.push('check_availability');
        return Promise.resolve({
          found: true,
          items: [
            {
              name: 'Тонометр автоматический (плечевой)',
              productRef: 'stub-tonometr-001',
              category: 'тонометры',
              available: true,
              qty: 5,
              price: 18500,
            },
          ],
          query: String(args['query'] ?? ''),
        });
      },
    },
  ] as unknown as Tool[];
}

function makeContext(
  logger: ReturnType<typeof createLogger>,
  language: 'ru' | 'kz' = 'ru',
): ToolContext {
  return {
    conversationId: '00000000-0000-4000-8000-000000000001',
    clientId: '00000000-0000-4000-8000-000000000002',
    channel: 'baileys',
    from: 'smoke-test',
    language,
    logger,
  } as unknown as ToolContext;
}

/** 24 хода истории: подбор небулайзера для ребёнка + имя клиента в начале. */
function longHistory(): ChatTurn[] {
  const turns: Array<[ChatTurn['role'], string]> = [
    ['user', 'Здравствуйте! Меня зовут Айгуль.'],
    ['assistant', 'Здравствуйте, Айгуль! Чем можем помочь?'],
    ['user', 'Ищу небулайзер для дочки, ей 5 лет.'],
    ['assistant', 'Хороший выбор для домашних ингаляций. Подскажите, как часто планируете пользоваться?'],
    ['user', 'Почти каждый месяц болеем, кашель долго держится.'],
    ['assistant', 'Понимаю. Для регулярного применения подойдёт компрессорный небулайзер — он надёжный.'],
    ['user', 'А он шумный? Дочка боится громких звуков.'],
    ['assistant', 'Компрессорные шумят сильнее. Если важна тишина — есть меш-небулайзеры, они почти бесшумные.'],
    ['user', 'Интересно. А по цене какая разница?'],
    ['assistant', 'Меш обычно дороже компрессорных. Точную цену подскажу по конкретной модели.'],
    ['user', 'Хорошо. А маска детская в комплекте?'],
    ['assistant', 'В большинстве комплектов есть детская и взрослая маски. Уточню по выбранной модели.'],
    ['user', 'Ещё у бабушки давление скачет, думаем про тонометр.'],
    ['assistant', 'Для бабушки удобен автоматический тонометр на плечо с крупными цифрами.'],
    ['user', 'Она в Талдыкоргане живёт, вы туда доставляете?'],
    ['assistant', 'Да, по Талдыкоргану доставка есть. Оформим, когда определимся с моделью.'],
    ['user', 'Спасибо. Вернёмся к небулайзеру: посоветуйте тихий.'],
    ['assistant', 'Тогда смотрим меш-небулайзер: тихий, компактный, подходит детям.'],
    ['user', 'Батарейки или от розетки?'],
    ['assistant', 'Меш-модели обычно работают и от батареек, и от USB — удобно в дороге.'],
    ['user', 'Здорово. Дочка аллергик, это важно?'],
    ['assistant', 'Для аллергиков важно промывать распылитель после каждого применения — расскажу по уходу.'],
    ['user', 'Хорошо, почти определилась.'],
    ['assistant', 'Отлично! Останется проверить наличие и оформить.'],
  ];
  return turns.map(([role, content]) => ({ role, content }));
}

interface ScenarioResult {
  name: string;
  ok: boolean;
  latencyMs: number;
  reply: string;
  note?: string;
}

async function main(): Promise<void> {
  const config = loadConfig();
  if (config.llm.provider !== 'vertex') {
    console.error('Запустите с LLM_PROVIDER=vertex (иначе смоук проверяет не Gemini).');
    process.exit(1);
  }

  const usage: UsageEntry[] = [];
  const gateFallbacks: string[] = [];
  const logger = makeCapturingLogger(usage, gateFallbacks);
  const results: ScenarioResult[] = [];

  console.log(line());
  console.log('СМОУК LLM-СЛОЯ: Vertex AI / Gemini');
  console.log(
    `проект=${config.vertex.projectId} регион=${config.vertex.location} модель=${config.vertex.model} фолбэк=${config.vertex.fallbackModel} thinkingBudget=${config.vertex.thinkingBudget}`,
  );
  console.log(line());

  // Клиент Vertex (как собирает config/openai.ts, но с логгером-сборщиком usage).
  const tokens = createTokenProvider({
    serviceAccountJson: config.vertex.serviceAccountJson ?? '',
    logger,
  });
  const vertexChat = createVertexChatCompletions({ config, logger, tokens });
  const llm: LlmClient = {
    baseURL: 'https://api.openai.com/v1',
    chat: { completions: vertexChat },
    embeddings: {
      create: () => Promise.reject(new Error('эмбеддинги в смоуке не используются')),
    },
  };

  // ── 1. Авторизация + прямой ping ──
  {
    const startedAt = Date.now();
    const completion = await vertexChat.create({
      model: 'ignored',
      max_completion_tokens: 50,
      messages: [{ role: 'user', content: 'Ответь одним словом: ок' }],
    });
    results.push({
      name: '1. Авторизация + ping generateContent',
      ok: (completion.choices[0]?.message.content ?? '').length > 0,
      latencyMs: Date.now() - startedAt,
      reply: completion.choices[0]?.message.content ?? '(пусто)',
      note: `модель ответа: ${completion.model}`,
    });
  }

  const agent = createAgentRunner({ openai: llm, config, logger });
  const promptBuilder = createPromptBuilder({ config });

  const runScenario = async (
    name: string,
    input: {
      userMessage: string;
      history?: ChatTurn[];
      summary?: string;
      relevant?: string[];
      /** Язык клиента (промпт и контекст инструментов); по умолчанию ru. */
      language?: 'ru' | 'kz';
    },
    check: (reply: string, toolCalls: string[]) => { ok: boolean; note?: string },
  ): Promise<void> => {
    const toolCalls: string[] = [];
    const startedAt = Date.now();
    const gateCountBefore = gateFallbacks.length;
    try {
      const language = input.language ?? 'ru';
      const result = await agent.run({
        systemPrompt: promptBuilder.build({ language, clientName: null, managerOnline: true }),
        summary: input.summary,
        relevant: input.relevant,
        history: input.history ?? [],
        userMessage: input.userMessage,
        tools: makeStubTools(toolCalls),
        context: makeContext(logger, language),
      });
      const verdict = check(result.reply, toolCalls);
      const gateReasons = gateFallbacks.slice(gateCountBefore);
      results.push({
        name,
        ok: verdict.ok,
        latencyMs: Date.now() - startedAt,
        reply: result.reply,
        note: [
          verdict.note,
          toolCalls.length > 0 ? `инструменты: ${toolCalls.join(', ')}` : 'без инструментов',
          gateReasons.length > 0 ? `⚠ грунт-гейт заменил ответ: ${gateReasons.join(', ')}` : undefined,
        ]
          .filter(Boolean)
          .join('; '),
      });
    } catch (error) {
      results.push({
        name,
        ok: false,
        latencyMs: Date.now() - startedAt,
        reply: `ОШИБКА: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  };

  // ── 2. Короткие диалоги (RU + KZ) ──
  await runScenario('2a. Короткий диалог (RU)', { userMessage: 'Здравствуйте! Тонометр есть в наличии?' }, (reply) => ({
    ok: reply.length > 0 && !/менеджер/i.test(reply),
  }));
  await runScenario(
    '2b. Короткий диалог (KZ)',
    { userMessage: 'Сәлеметсіз бе! Тонометр бар ма?', language: 'kz' },
    (reply) => ({
      ok: reply.length > 0 && /[әғқңөұүһі]/i.test(reply),
      note: 'ответ должен быть на казахском (проверка по спецбуквам); вежливое «сіз» — глазами',
    }),
  );

  // ── 3. Длинный диалог ──
  await runScenario(
    '3. Длинный диалог (24 хода + сводка + релевантное)',
    {
      userMessage: 'Давайте проверим, есть ли тихий небулайзер в наличии, и я заберу.',
      history: longHistory(),
      summary:
        'Клиентка Айгуль подбирает небулайзер для дочери 5 лет (аллергик, боится шума) и присматривает тонометр для бабушки из Талдыкоргана.',
      relevant: ['Клиентка предпочитает тихие приборы; дочь 5 лет, аллергик.'],
    },
    (reply) => ({ ok: reply.length > 0 }),
  );

  // ── 4. Сохранение контекста (вопрос без слова «доставка» — иначе сработает
  //       детерминированный перехват delivery.ts мимо LLM) ──
  await runScenario(
    '4. Сохранение контекста (вопрос про ранний ход)',
    {
      userMessage: 'Кстати, напомните — сколько лет моей дочке? И для кого мы смотрели тонометр?',
      history: longHistory(),
    },
    (reply) => ({
      ok: /(5|пять|бес)\s*(лет|года|жас)?/i.test(reply) && /бабушк|әже/i.test(reply),
      note: 'ожидаем «5 лет» и «для бабушки» из ранних ходов истории',
    }),
  );

  // ── 4b. Принудительный tool-call (кодовый барьер guardrails). Политика прода (prompt.ts §цена):
  //       бот НИКОГДА не называет цену — «Точную стоимость подтвердит консультант при оформлении».
  //       Проверяем: инструмент вызван (форс сработал), выдуманного числа-цены в ответе НЕТ.
  await runScenario(
    '4b. Форс-инструмент: вопрос цены → check_availability, без цены в ответе',
    { userMessage: 'Сколько стоит тонометр?' },
    (reply, toolCalls) => ({
      ok:
        toolCalls.includes('check_availability') &&
        !/\d[\d\s]{3,}/.test(reply) &&
        /стоимост|цен|бағас|құн/i.test(reply),
      note: 'форс check_availability + ответ про стоимость без числа (политика: цену называет консультант)',
    }),
  );

  // ── 4c. Регрессия инцидента 2026-07-02: короткий контекстный ответ БЕЗ товарного слова после
  //       уточняющего вопроса бота должен форсить knowledge_search (continuesProductSelection),
  //       иначе gemini-2.5-pro отвечает «по своим знаниям» и ловится ungrounded_technical_claim →
  //       клиент трижды подряд получает safeFallback вместо совета. См. classifyIntent(history).
  await runScenario(
    '4c. Продолжение подбора без товарного слова после уточняющего вопроса (regression 02.07)',
    {
      userMessage: 'Ребенку 2 года',
      history: [
        { role: 'user', content: 'Мне нужен ингалятор. Подскажите хороший если у вас есть. Спасибо' },
        {
          role: 'assistant',
          content: 'Чтобы подобрать лучший вариант, для кого ищете ингалятор: для взрослого или ребёнка?',
        },
      ],
    },
    (reply, toolCalls) => ({
      ok: toolCalls.includes('knowledge_search') && reply.length > 0,
      note: 'форс knowledge_search по continuesProductSelection (нет товарного слова в этом сообщении)',
    }),
  );

  // ── 5. Обработка ошибок ──
  {
    // 5a. Несуществующая основная модель → авто-фолбэк на flash.
    const badPrimary: AppConfig = {
      ...config,
      vertex: { ...config.vertex, model: 'gemini-nonexistent-model' },
    };
    const chatWithFallback = createVertexChatCompletions({ config: badPrimary, logger, tokens });
    const startedAt = Date.now();
    try {
      const completion = await chatWithFallback.create({
        model: 'ignored',
        max_completion_tokens: 50,
        messages: [{ role: 'user', content: 'Ответь одним словом: ок' }],
      });
      results.push({
        name: '5a. Недоступна основная модель → фолбэк flash',
        ok: completion.model === config.vertex.fallbackModel,
        latencyMs: Date.now() - startedAt,
        reply: completion.choices[0]?.message.content ?? '(пусто)',
        note: `ответила модель: ${completion.model}`,
      });
    } catch (error) {
      results.push({
        name: '5a. Недоступна основная модель → фолбэк flash',
        ok: false,
        latencyMs: Date.now() - startedAt,
        reply: `ОШИБКА: ${error instanceof Error ? error.message : String(error)}`,
      });
    }

    // 5b. Обе модели недоступны → исключение (его ловит контур эскалации оркестратора).
    const bothBad: AppConfig = {
      ...config,
      vertex: {
        ...config.vertex,
        model: 'gemini-nonexistent-a',
        fallbackModel: 'gemini-nonexistent-b',
      },
    };
    const chatBroken = createVertexChatCompletions({ config: bothBad, logger, tokens });
    const startedAt2 = Date.now();
    try {
      await chatBroken.create({
        model: 'ignored',
        max_completion_tokens: 20,
        messages: [{ role: 'user', content: 'ок' }],
      });
      results.push({
        name: '5b. Обе модели недоступны → исключение',
        ok: false,
        latencyMs: Date.now() - startedAt2,
        reply: 'не бросило исключение (ожидали ошибку)',
      });
    } catch (error) {
      results.push({
        name: '5b. Обе модели недоступны → исключение',
        ok: true,
        latencyMs: Date.now() - startedAt2,
        reply: `исключение получено: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }

  // ── Отчёт ──
  console.log(line());
  console.log('РЕЗУЛЬТАТЫ СЦЕНАРИЕВ');
  console.log(line());
  for (const result of results) {
    console.log(`${result.ok ? '✅' : '❌'} ${result.name} — ${result.latencyMs} мс`);
    console.log(`   ответ: ${result.reply.slice(0, 200).replace(/\n/g, ' ')}`);
    if (result.note) console.log(`   ${result.note}`);
  }

  console.log(line());
  console.log('СКОРОСТЬ И СТОИМОСТЬ (по вызовам моделей)');
  console.log(line());
  const byModel = new Map<string, { calls: number; input: number; output: number; thoughts: number; latencies: number[] }>();
  for (const entry of usage) {
    const agg = byModel.get(entry.model) ?? { calls: 0, input: 0, output: 0, thoughts: 0, latencies: [] };
    agg.calls += 1;
    agg.input += entry.promptTokens;
    agg.output += entry.outputTokens;
    agg.thoughts += entry.thoughtsTokens;
    agg.latencies.push(entry.latencyMs);
    byModel.set(entry.model, agg);
  }
  let totalCost = 0;
  for (const [model, agg] of byModel) {
    const price = PRICE[model];
    const sorted = [...agg.latencies].sort((a, b) => a - b);
    const p50 = sorted[Math.floor(sorted.length / 2)] ?? 0;
    const max = sorted[sorted.length - 1] ?? 0;
    // Выходные токены оплачиваются вместе с thinking-токенами.
    const cost = price ? (agg.input / 1e6) * price.input + ((agg.output + agg.thoughts) / 1e6) * price.output : NaN;
    if (!Number.isNaN(cost)) totalCost += cost;
    console.log(
      `${model}: вызовов=${agg.calls}, вход=${agg.input}, выход=${agg.output} (+thinking=${agg.thoughts}), ` +
        `латентность p50=${p50}мс max=${max}мс, стоимость≈$${Number.isNaN(cost) ? '?' : cost.toFixed(4)}`,
    );
  }
  console.log(`ИТОГО за смоук: ≈$${totalCost.toFixed(4)}`);
  console.log(line());

  const failed = results.filter((r) => !r.ok);
  if (failed.length > 0) {
    console.log(`❌ ПРОВАЛЕНО СЦЕНАРИЕВ: ${failed.length} — прод НЕ переключать.`);
    process.exit(1);
  }
  console.log('✅ Все сценарии пройдены. Ответы 2b/3 проверить глазами (язык/тон), затем можно переключать прод.');
}

main().catch((error) => {
  console.error('Смоук упал:', error);
  process.exit(1);
});
