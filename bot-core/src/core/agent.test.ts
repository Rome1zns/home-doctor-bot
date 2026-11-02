// OWNER: PROMPT 9 (Агент: цикл function calling). Юнит-тесты цикла с замоканным OpenAI и
// замоканными Tool. Проходят без сети: chat.completions.create и Tool.execute — vi.fn.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type OpenAI from 'openai';
import type { AppConfig } from '../config/env.js';
import { createLogger } from '../config/logger.js';
import type { AgentRunInput, Tool, ToolContext } from '../domain/index.js';
import {
  MAX_AGENT_ITERATIONS,
  createAgentRunner,
  type AgentRunnerDeps,
} from './agent.js';

const MODEL = 'gpt-5.4-nano';

type CreateMock = ReturnType<typeof vi.fn>;

let create: CreateMock;

function makeDeps(): AgentRunnerDeps {
  const openai = { chat: { completions: { create } } } as unknown as OpenAI;
  const config = {
    openai: { model: MODEL },
    llm: { provider: 'openai' },
  } as unknown as AppConfig;
  const logger = createLogger({ level: 'error', sink: () => {} });
  return { openai, config, logger };
}

function makeCtx(): ToolContext {
  return {
    conversationId: '11111111-1111-1111-1111-111111111111',
    clientId: '22222222-2222-2222-2222-222222222222',
    channel: 'baileys',
    from: '77001234567',
    language: 'ru',
    logger: createLogger({ level: 'error', sink: () => {} }),
  } as unknown as ToolContext;
}

/** Инструмент-заглушка с замоканным execute (тела инструментов — зона PROMPT 10). */
function makeTool(
  name: Tool['name'],
  execute: (args: Record<string, unknown>, ctx: ToolContext) => Promise<unknown>,
): Tool {
  return {
    name,
    description: `тест-инструмент ${name}`,
    parameters: { type: 'object', properties: {} },
    execute: vi.fn(execute),
  };
}

function makeInput(overrides: Partial<AgentRunInput> = {}): AgentRunInput {
  return {
    systemPrompt: 'СИСТЕМНЫЙ ПРОМПТ',
    history: [],
    userMessage: 'Есть ингалятор Omron?',
    tools: [],
    context: makeCtx(),
    ...overrides,
  };
}

/** Ответ модели с запросом инструментов. */
function toolCallReply(
  calls: Array<{ id: string; name: string; args: unknown }>,
  content: string | null = null,
) {
  return {
    choices: [
      {
        index: 0,
        finish_reason: 'tool_calls',
        message: {
          role: 'assistant',
          content,
          tool_calls: calls.map((call) => ({
            id: call.id,
            type: 'function',
            function: {
              name: call.name,
              arguments: typeof call.args === 'string' ? call.args : JSON.stringify(call.args),
            },
          })),
        },
      },
    ],
  };
}

/** Финальный текстовый ответ модели. */
function textReply(content: string) {
  return {
    choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content } }],
  };
}

/** Параметры n-го вызова create. */
function createParams(call = 0): {
  model: string;
  messages: Array<{ role: string; content: unknown; tool_call_id?: string }>;
  tools?: unknown[];
  tool_choice?: unknown;
} {
  return create.mock.calls[call]?.[0] as never;
}

beforeEach(() => {
  create = vi.fn();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('AgentRunner.run — детерминированный перехват доставки (минуя LLM)', () => {
  it('на «У вас есть доставка?» отвечает по правилу и НЕ вызывает модель', async () => {
    const runner = createAgentRunner(makeDeps());
    const result = await runner.run(makeInput({ userMessage: 'У вас есть доставка?' }));

    expect(create).not.toHaveBeenCalled();
    expect(result.toolInvocations).toHaveLength(0);
    expect(result.reply).toBe(
      'Да. По Талдыкоргану — через Яндекс, по другим городам Казахстана — Казпочтой.',
    );
  });

  it('city-follow-up «А в Павлодар?» после ответа о доставке → Казпочта, без «Павлодар» и без модели', async () => {
    const runner = createAgentRunner(makeDeps());
    const result = await runner.run(
      makeInput({
        userMessage: 'А в Павлодар?',
        history: [
          { role: 'user', content: 'Есть доставка?' },
          {
            role: 'assistant',
            content: 'Да. По Талдыкоргану — через Яндекс, по другим городам Казахстана — Казпочтой.',
          },
        ],
      }),
    );

    expect(create).not.toHaveBeenCalled();
    expect(result.reply).toBe('В другие города Казахстана — Казпочтой.');
    expect(result.reply).not.toMatch(/павлодар/i);
  });
});

describe('AgentRunner.run — базовый цикл с инструментом', () => {
  it('исполняет запрошенный инструмент, прокидывает результат модели и завершается текстом', async () => {
    const execute = vi.fn().mockResolvedValue({ found: true, name: 'Omron CompAir' });
    const tool = makeTool('check_availability', execute);
    create
      .mockResolvedValueOnce(toolCallReply([{ id: 'c1', name: 'check_availability', args: { query: 'Omron' } }]))
      .mockResolvedValueOnce(textReply('Да, Omron CompAir в наличии.'));

    const runner = createAgentRunner(makeDeps());
    const ctx = makeCtx();
    const result = await runner.run(makeInput({ tools: [tool], context: ctx }));

    // Инструмент вызван с разобранными аргументами и контекстом.
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledWith({ query: 'Omron' }, ctx);

    // Две итерации модели: запрос инструмента + финальный текст.
    expect(create).toHaveBeenCalledTimes(2);

    // Первый вызов: системный промпт + пользовательское сообщение, tools переданы,
    // предметный запрос форсит check_availability в коде.
    const first = createParams(0);
    expect(first.model).toBe(MODEL);
    expect(first.messages[0]).toEqual({ role: 'system', content: 'СИСТЕМНЫЙ ПРОМПТ' });
    expect(first.messages.at(-1)).toEqual({ role: 'user', content: 'Есть ингалятор Omron?' });
    expect(first.tools).toHaveLength(1);
    expect(first.tool_choice).toEqual({ type: 'function', function: { name: 'check_availability' } });

    // Второй вызов содержит ассистентский ход с tool_calls и tool-результат по tool_call_id.
    const second = createParams(1);
    const toolMsg = second.messages.find((m) => m.role === 'tool');
    expect(toolMsg?.tool_call_id).toBe('c1');
    expect(toolMsg?.content).toBe(JSON.stringify({ found: true, name: 'Omron CompAir' }));

    // Итоговый результат.
    expect(result.reply).toBe('Да, Omron CompAir в наличии.');
    expect(result.toolInvocations).toEqual([
      { name: 'check_availability', args: { query: 'Omron' }, result: { found: true, name: 'Omron CompAir' } },
    ]);
  });

  it('без инструментов делает один вызов и сразу возвращает текст', async () => {
    create.mockResolvedValueOnce(textReply('Здравствуйте! Чем помочь?'));
    const runner = createAgentRunner(makeDeps());

    const result = await runner.run(makeInput({ tools: [], userMessage: 'привет' }));

    expect(create).toHaveBeenCalledTimes(1);
    // Без инструментов tools/tool_choice не передаются (OpenAI не принимает пустой массив).
    expect(createParams(0).tools).toBeUndefined();
    expect(createParams(0).tool_choice).toBeUndefined();
    expect(result.reply).toBe('Здравствуйте! Чем помочь?');
    expect(result.toolInvocations).toEqual([]);
  });

  it('встраивает слоёную память (summary + relevant) и историю в сообщения', async () => {
    create.mockResolvedValueOnce(textReply('ок'));
    const runner = createAgentRunner(makeDeps());

    await runner.run(
      makeInput({
        summary: 'Клиент спрашивал про тонометры Omron за 18 900 ₸.',
        relevant: ['Любит Omron', '  ', 'Город Алматы'],
        userMessage: 'привет',
        history: [
          { role: 'user', content: 'привет' },
          { role: 'assistant', content: 'Здравствуйте!' },
        ],
      }),
    );

    const messages = createParams(0).messages;
    const systemContents = messages.filter((m) => m.role === 'system').map((m) => m.content as string);
    expect(systemContents[0]).toBe('СИСТЕМНЫЙ ПРОМПТ');
    expect(systemContents.some((c) => c.includes('Клиент спрашивал про тонометры'))).toBe(true);
    expect(systemContents.join('\n')).not.toMatch(/Omron|18 900/);
    // Пустой relevant-элемент отфильтрован, непустые — в списке.
    const relevantBlock = systemContents.find((c) => c.startsWith('Релевантные детали'));
    expect(relevantBlock).toContain('Город Алматы');
    expect(relevantBlock).not.toContain('- \n- Город');
    // История на месте, в правильных ролях.
    expect(messages.some((m) => m.role === 'user' && m.content === 'привет')).toBe(true);
    expect(messages.some((m) => m.role === 'assistant' && m.content === 'Здравствуйте!')).toBe(true);
  });
});

describe('AgentRunner.run — параллельные вызовы', () => {
  it('исполняет несколько tool_calls из одного хода и возвращает оба результата модели', async () => {
    const knowledge = vi.fn().mockResolvedValue({ answer: 'есть аналоги' });
    const availability = vi.fn().mockResolvedValue({ inStock: 2 });
    create
      .mockResolvedValueOnce(
        toolCallReply([
          { id: 'k1', name: 'knowledge_search', args: { query: 'аналоги' } },
          { id: 'a1', name: 'check_availability', args: { query: 'аналоги' } },
        ]),
      )
      .mockResolvedValueOnce(textReply('Готово.'));

    const runner = createAgentRunner(makeDeps());
    const result = await runner.run(
      makeInput({
        tools: [makeTool('knowledge_search', knowledge), makeTool('check_availability', availability)],
      }),
    );

    expect(knowledge).toHaveBeenCalledTimes(1);
    expect(availability).toHaveBeenCalledTimes(1);

    const toolMsgs = createParams(1).messages.filter((m) => m.role === 'tool');
    expect(toolMsgs.map((m) => m.tool_call_id).sort()).toEqual(['a1', 'k1']);
    expect(result.toolInvocations).toHaveLength(2);
    expect(result.reply).toBe('Готово.');
  });
});

describe('AgentRunner.run — продолжение подбора товара по истории (фикс инцидента 2026-07-02, Vertex/Gemini)', () => {
  // Воспроизводит реальный диалог: клиент отвечает на уточняющий вопрос бота коротко, без товарного
  // слова («Ребенку 2 года»). До фикса classifyIntent видел только текущее сообщение → tool_choice
  // оставался 'auto' → модель (в инциденте — gemini-2.5-pro) вправе ответить напрямую без
  // knowledge_search, и такой ответ ловился выходным гейтом ungrounded_technical_claim. Теперь
  // continuesProductSelection форсит knowledge_search уже на первой итерации.
  const historyAfterClarifyingQuestion: AgentRunInput['history'] = [
    { role: 'user', content: 'Мне нужен ингалятор. Подскажите хороший.' },
    {
      role: 'assistant',
      content: 'Чтобы подобрать лучший вариант, для кого ищете ингалятор: для взрослого или ребёнка?',
    },
  ];

  it('короткий контекстный ответ без товарного слова → tool_choice форсирует knowledge_search (не auto)', async () => {
    const knowledge = vi.fn().mockResolvedValue({
      found: true,
      answer: 'Для детей от 2 лет подходят компрессорные небулайзеры с детской маской.',
    });
    create
      .mockResolvedValueOnce(
        toolCallReply([{ id: 'k1', name: 'knowledge_search', args: { query: 'небулайзер ребёнку 2 года' } }]),
      )
      .mockResolvedValueOnce(textReply('Для двухлетнего ребёнка подойдёт компрессорный небулайзер с маской.'));

    const runner = createAgentRunner(makeDeps());
    const result = await runner.run(
      makeInput({
        userMessage: 'Ребенку 2 года',
        history: historyAfterClarifyingQuestion,
        tools: [makeTool('knowledge_search', knowledge)],
      }),
    );

    // Ключевая проверка фикса: модель ПРИНУЖДЕНА позвать knowledge_search на первой итерации,
    // а не оставлена на 'auto' (как было до фикса — источник ложных safeFallback).
    expect(createParams(0).tool_choice).toEqual({
      type: 'function',
      function: { name: 'knowledge_search' },
    });
    expect(knowledge).toHaveBeenCalledTimes(1);
    expect(result.toolInvocations).toHaveLength(1);
    expect(result.reply).toBe('Для двухлетнего ребёнка подойдёт компрессорный небулайзер с маской.');
  });

  it('опечатка в товарном слове («ингплятор») в контексте подбора → тоже форсирует knowledge_search', async () => {
    const knowledge = vi.fn().mockResolvedValue({ found: true, answer: 'С насадками для детей — компрессорные.' });
    create
      .mockResolvedValueOnce(
        toolCallReply([{ id: 'k1', name: 'knowledge_search', args: { query: 'небулайзер с насадками ларингит' } }]),
      )
      .mockResolvedValueOnce(textReply('Подойдёт компрессорный небулайзер с насадками.'));

    const runner = createAgentRunner(makeDeps());
    const result = await runner.run(
      makeInput({
        userMessage: 'Мнн нужен хороший ингплятор. С насадками. У ребенка ларингит',
        history: historyAfterClarifyingQuestion,
        tools: [makeTool('knowledge_search', knowledge)],
      }),
    );

    expect(createParams(0).tool_choice).toEqual({
      type: 'function',
      function: { name: 'knowledge_search' },
    });
    expect(result.reply).toBe('Подойдёт компрессорный небулайзер с насадками.');
  });

  it('без истории то же короткое сообщение НЕ форсирует инструмент (regression guard — старое поведение цело)', async () => {
    const knowledge = vi.fn().mockResolvedValue({ found: true, answer: 'нет данных' });
    create.mockResolvedValueOnce(textReply('Уточните, пожалуйста, что вас интересует?'));
    const runner = createAgentRunner(makeDeps());

    await runner.run(
      makeInput({
        userMessage: 'Ребенку 2 года',
        history: [],
        tools: [makeTool('knowledge_search', knowledge)],
      }),
    );

    expect(createParams(0).tool_choice).toBe('auto');
    expect(knowledge).not.toHaveBeenCalled();
  });
});

describe('AgentRunner.run — восстановление при ошибках', () => {
  it('исключение инструмента уходит модели как {error}, фиксируется в инвокации, цикл продолжается', async () => {
    const execute = vi.fn().mockRejectedValue(new Error('1С недоступна'));
    create
      .mockResolvedValueOnce(toolCallReply([{ id: 'c1', name: 'check_availability', args: { query: 'x' } }]))
      .mockResolvedValueOnce(textReply('Сейчас уточню у консультанта.'));

    const runner = createAgentRunner(makeDeps());
    const result = await runner.run(makeInput({ tools: [makeTool('check_availability', execute)] }));

    const toolMsg = createParams(1).messages.find((m) => m.role === 'tool');
    expect(toolMsg?.content).toBe(JSON.stringify({ error: '1С недоступна' }));
    expect(result.toolInvocations[0]).toMatchObject({
      name: 'check_availability',
      result: null,
      error: '1С недоступна',
    });
    expect(result.reply).toBe('Сейчас уточню у консультанта.');
  });

  it('кривые аргументы (невалидный JSON): execute не зовётся, ошибка уходит модели', async () => {
    const execute = vi.fn();
    create
      .mockResolvedValueOnce(toolCallReply([{ id: 'c1', name: 'check_availability', args: '{не json' }]))
      .mockResolvedValueOnce(textReply('ок'));

    const runner = createAgentRunner(makeDeps());
    const result = await runner.run(makeInput({ tools: [makeTool('check_availability', execute)] }));

    expect(execute).not.toHaveBeenCalled();
    const toolMsg = createParams(1).messages.find((m) => m.role === 'tool');
    expect(String(toolMsg?.content)).toContain('невалидные аргументы');
    expect(result.toolInvocations[0]?.error).toContain('невалидные аргументы');
    expect(result.toolInvocations[0]?.args).toEqual({});
  });

  it('аргументы не-объект (JSON-массив) трактуются как невалидные', async () => {
    const execute = vi.fn();
    create
      .mockResolvedValueOnce(toolCallReply([{ id: 'c1', name: 'check_availability', args: [1, 2, 3] }]))
      .mockResolvedValueOnce(textReply('ок'));

    const runner = createAgentRunner(makeDeps());
    const result = await runner.run(makeInput({ tools: [makeTool('check_availability', execute)] }));

    expect(execute).not.toHaveBeenCalled();
    expect(result.toolInvocations[0]?.error).toContain('невалидные аргументы');
  });

  it('неизвестный инструмент: ошибка уходит модели, ничего не исполняется', async () => {
    const execute = vi.fn();
    create
      .mockResolvedValueOnce(toolCallReply([{ id: 'c1', name: 'no_such_tool', args: {} }]))
      .mockResolvedValueOnce(textReply('ок'));

    const runner = createAgentRunner(makeDeps());
    const result = await runner.run(makeInput({ tools: [makeTool('check_availability', execute)] }));

    expect(execute).not.toHaveBeenCalled();
    const toolMsg = createParams(1).messages.find((m) => m.role === 'tool');
    expect(String(toolMsg?.content)).toContain('неизвестный инструмент');
    expect(result.toolInvocations[0]?.error).toContain('неизвестный инструмент');
  });

  it('пустой ответ модели (нет choices) → AgentRunnerError', async () => {
    create.mockResolvedValueOnce({ choices: [] });
    const runner = createAgentRunner(makeDeps());

    await expect(runner.run(makeInput())).rejects.toThrow('не вернула');
  });
});

describe('AgentRunner.run — лимит итераций', () => {
  it('останавливается на потолке, на последней итерации форсирует tool_choice=none', async () => {
    const execute = vi.fn().mockResolvedValue({ ok: true });
    // Модель упорно просит инструмент на каждом шаге.
    create.mockResolvedValue(toolCallReply([{ id: 'c1', name: 'check_availability', args: {} }]));

    const runner = createAgentRunner(makeDeps());
    const result = await runner.run(makeInput({ tools: [makeTool('check_availability', execute)] }));

    // Ровно MAX_AGENT_ITERATIONS модельных вызовов, не больше.
    expect(create).toHaveBeenCalledTimes(MAX_AGENT_ITERATIONS);
    // На последней итерации инструменты запрещены.
    expect(createParams(MAX_AGENT_ITERATIONS - 1).tool_choice).toBe('none');
    // На предыдущих — auto.
    expect(createParams(0).tool_choice).toEqual({
      type: 'function',
      function: { name: 'check_availability' },
    });
    // Инструмент исполнен на каждом раунде, кроме последнего (форс-none).
    expect(execute).toHaveBeenCalledTimes(MAX_AGENT_ITERATIONS - 1);
    // Возврат без исключения.
    expect(result.toolInvocations).toHaveLength(MAX_AGENT_ITERATIONS - 1);
  });

  it('если модель подчиняется none и даёт текст на последней итерации — возвращает его', async () => {
    const execute = vi.fn().mockResolvedValue({ ok: true });
    for (let i = 0; i < MAX_AGENT_ITERATIONS - 1; i++) {
      create.mockResolvedValueOnce(toolCallReply([{ id: `c${i}`, name: 'check_availability', args: {} }]));
    }
    create.mockResolvedValueOnce(textReply('Финальный ответ.'));

    const runner = createAgentRunner(makeDeps());
    const result = await runner.run(makeInput({ tools: [makeTool('check_availability', execute)] }));

    expect(create).toHaveBeenCalledTimes(MAX_AGENT_ITERATIONS);
    expect(result.reply).toBe('Финальный ответ.');
  });
});

describe('AgentRunner.run — терминология возраста (раздел 25)', () => {
  const UNDERAGE_RE = /подрост|несовершеннолет|тинейджер/i;

  it('чистый ответ не запускает переформулировку (один вызов)', async () => {
    create.mockResolvedValueOnce(textReply('Этот тонометр подойдёт человеку до 18 лет.'));
    const runner = createAgentRunner(makeDeps());

    const result = await runner.run(makeInput({ tools: [], userMessage: 'Какой тонометр для сына?' }));

    expect(create).toHaveBeenCalledTimes(1);
    expect(result.reply).toBe('Этот тонометр подойдёт человеку до 18 лет.');
  });

  it('запрещённое слово → переформулировка через «до 18 лет» (доп. вызов модели)', async () => {
    create
      .mockResolvedValueOnce(textReply('Этот тонометр подойдёт подростку.'))
      .mockResolvedValueOnce(textReply('Этот тонометр подойдёт человеку до 18 лет.'));
    const runner = createAgentRunner(makeDeps());

    const result = await runner.run(
      makeInput({ tools: [], userMessage: 'Какой тонометр подойдёт подростку?' }),
    );

    // Финальный текст + одна переформулировка.
    expect(create).toHaveBeenCalledTimes(2);
    // Переформулировка идёт без инструментов.
    expect(createParams(1).tools).toBeUndefined();
    expect(result.reply).toBe('Этот тонометр подойдёт человеку до 18 лет.');
    expect(result.reply).not.toMatch(UNDERAGE_RE);
  });

  it('если переформулировка не убрала слово — детерминированная замена санитайзера добивает инвариант', async () => {
    create
      .mockResolvedValueOnce(textReply('Подойдёт подростку.'))
      // модель «не справилась»: всё ещё содержит запрещённое слово
      .mockResolvedValueOnce(textReply('Всё равно для подростка.'));
    const runner = createAgentRunner(makeDeps());

    const result = await runner.run(
      makeInput({ tools: [], userMessage: 'Что посоветуете подростку?' }),
    );

    expect(create).toHaveBeenCalledTimes(2);
    // Исходный черновик ('Подойдёт подростку.') прошёл детерминированную замену в sanitizeClientReply.
    expect(result.reply).not.toMatch(UNDERAGE_RE);
    expect(result.reply).toContain('до 18 лет');
  });

  it('сбой переформулировки (ошибка модели) → инвариант держит детерминированная замена', async () => {
    create
      .mockResolvedValueOnce(textReply('Для тинейджера советую этот.'))
      .mockRejectedValueOnce(new Error('rate limit'));
    const runner = createAgentRunner(makeDeps());

    const result = await runner.run(
      makeInput({ tools: [], userMessage: 'А для тинейджера что?' }),
    );

    expect(create).toHaveBeenCalledTimes(2);
    expect(result.reply).not.toMatch(UNDERAGE_RE);
    expect(result.reply).toContain('до 18 лет');
  });
});
