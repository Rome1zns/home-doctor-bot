// OWNER: PROMPT 9 (Агент: цикл function calling). Реализация.
//
// AgentRunner — цикл оркестрации модели gpt-5.4-nano (одна модель, без маршрутизации,
// общий клиент OpenAI). Принимает системный промпт, слоёную память (сводка + релевантные
// детали), краткую историю, текущее сообщение и инструменты; гоняет tool-calls до финального
// текста (ARCHITECTURE §4).
//
// Границы ответственности: жёсткие правила поведения бота (медграница, «наличие только после
// check_availability», принудительная эскалация на фото и т.п.) живут в СИСТЕМНОМ ПРОМПТЕ
// (PROMPT 11) и в ТЕЛАХ ИНСТРУМЕНТОВ (PROMPT 10). Агент сам тел инструментов не реализует и
// правил не «зашивает» — он честно прогоняет модель и переданные Tool-объекты по контракту,
// аккуратно восстанавливаясь после ошибок инструмента и кривых аргументов.

import type OpenAI from 'openai';
import type { AppConfig } from '../config/env.js';
import type { Logger } from '../config/logger.js';
import type { LlmClient } from '../llm/types.js';
import type {
  AgentRunInput,
  AgentRunResult,
  AgentRunner,
  Tool,
  ToolContext,
  ToolInvocation,
  ToolName,
} from '../domain/index.js';
import {
  classifyIntent,
  containsUnderageTerm,
  contactEvidenceMessage,
  groundingGate,
  nextForcedToolChoice,
  sanitizeMemoryText,
} from './guardrails.js';
import { resolveDeliveryReply } from './delivery.js';
import { resolveContactsReply } from './contacts.js';

export interface AgentRunnerDeps {
  /** LLM-клиент (OpenAI или фасад Vertex/Gemini — по LLM_PROVIDER; см. config/openai.ts). */
  openai: LlmClient;
  config: AppConfig;
  logger: Logger;
}

/**
 * Жёсткий потолок модельных вызовов за один прогон. Даёт до (N-1) раундов инструментов плюс
 * гарантированный финальный текст: на последней итерации tool_choice форсируется в 'none',
 * поэтому модель обязана выдать ответ, а не зациклиться на инструментах.
 */
export const MAX_AGENT_ITERATIONS = 8;

/**
 * Потолок длины ответа модели за вызов. Бот отвечает коротко (WhatsApp), а инструменты несут
 * основную нагрузку — ограничение бережёт стоимость/латентность и страхует от «простыни».
 */
export const MAX_COMPLETION_TOKENS = 800;

/** Ошибка прогона агента (например, модель не вернула ни одного варианта). */
export class AgentRunnerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AgentRunnerError';
  }
}

/** Человекочитаемое сообщение из произвольного значения ошибки (catch → unknown). */
function describeError(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  try {
    return JSON.stringify(error) ?? String(error);
  } catch {
    return String(error);
  }
}

/** Сериализация результата инструмента в строку для модели (content tool-сообщения). */
function stringifyForModel(value: unknown): string {
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value) ?? 'null';
  } catch {
    return String(value);
  }
}

/** Собрать стартовый список сообщений: системный промпт + слоёная память + история + запрос. */
function buildInitialMessages(
  input: AgentRunInput,
  extraSystemMessages: string[] = [],
): OpenAI.ChatCompletionMessageParam[] {
  const messages: OpenAI.ChatCompletionMessageParam[] = [
    { role: 'system', content: input.systemPrompt },
  ];

  const summary = sanitizeMemoryText(input.summary ?? '').trim();
  if (summary) {
    messages.push({ role: 'system', content: `Сводка предыдущего диалога:\n${summary}` });
  }

  const relevant = (input.relevant ?? [])
    .map((item) => sanitizeMemoryText(item).trim())
    .filter((item) => item.length > 0);
  if (relevant.length > 0) {
    messages.push({
      role: 'system',
      content: `Релевантные детали из памяти диалога:\n${relevant.map((item) => `- ${item}`).join('\n')}`,
    });
  }

  for (const content of extraSystemMessages) {
    messages.push({ role: 'system', content });
  }

  for (const turn of input.history) {
    const content = sanitizeMemoryText(turn.content);
    if (content.length === 0) continue;
    if (turn.role === 'assistant') {
      messages.push({ role: 'assistant', content });
    } else {
      messages.push({ role: 'user', content });
    }
  }

  messages.push({ role: 'user', content: input.userMessage });
  return messages;
}

/**
 * Инструкция переформулировки (раздел 25): убрать запрещённую возрастную лексику, сохранив
 * грамматику, язык, смысл и тон. Это ОСНОВНОЙ путь устранения слова (детерминированная замена в
 * sanitizeClientReply — лишь страховочный фолбэк, который может слегка ломать согласование).
 */
const UNDERAGE_REWRITE_INSTRUCTION = `Ты — редактор ответа аптечного консультанта. Перепиши присланный текст, ПОЛНОСТЬЮ убрав слова «подросток», «несовершеннолетний», «тинейджер» и любые их формы (падеж, род, число, в т.ч. прилагательное «подростковый»). О человеке младше 18 лет говори ТОЛЬКО оборотом «до 18 лет», грамматически корректно встроенным во фразу (например «клиенту до 18 лет», «человеку до 18 лет», «для тех, кому до 18 лет», «для возраста до 18 лет»). Если текст на казахском — используй «18 жасқа дейінгі». Сохрани язык исходного текста, его смысл, тон и примерную длину; не добавляй пояснений и ничего не меняй, кроме запрещённых слов. Верни ТОЛЬКО переписанный текст, без кавычек и комментариев.`;

/**
 * Одна дополнительная модель-итерация для переформулировки черновика без запрещённой возрастной
 * лексики (раздел 25). Без инструментов и без tool_choice. Возвращает переписанный текст или null
 * (пусто/сбой) — тогда вызывающий оставляет исходный черновик, а инвариант добивает санитайзер.
 */
async function reformulateUnderageDraft(
  openai: LlmClient,
  model: string,
  draft: string,
  log: Logger,
): Promise<string | null> {
  try {
    const completion = await openai.chat.completions.create({
      model,
      max_completion_tokens: MAX_COMPLETION_TOKENS,
      messages: [
        { role: 'system', content: UNDERAGE_REWRITE_INSTRUCTION },
        { role: 'user', content: draft },
      ],
    });
    const rewritten = completion.choices[0]?.message?.content?.trim();
    return rewritten && rewritten.length > 0 ? rewritten : null;
  } catch (error) {
    log.warn('терминология: переформулировка не удалась — детерминированный фолбэк санитайзера', {
      error,
    });
    return null;
  }
}

/** Описания инструментов в формате OpenAI function calling. */
function buildToolDefs(tools: Tool[]): OpenAI.ChatCompletionTool[] {
  return tools.map((tool) => ({
    type: 'function',
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    },
  }));
}

/**
 * Исполнить один tool-call. ВСЕГДА возвращает tool-сообщение по tool_call_id (даже на ошибке) —
 * иначе следующий запрос к модели упадёт: OpenAI требует ответ на каждый запрошенный вызов.
 * Ошибки (кривой JSON, не-объект, неизвестный инструмент, исключение execute) уходят модели
 * как {error}, чтобы она могла исправиться/переспросить/эскалировать, и фиксируются в инвокации.
 */
async function executeToolCall(
  toolCall: OpenAI.ChatCompletionMessageToolCall,
  toolsByName: Map<string, Tool>,
  ctx: ToolContext,
  log: Logger,
): Promise<{ message: OpenAI.ChatCompletionToolMessageParam; invocation: ToolInvocation }> {
  const callId = toolCall.id;
  const name = toolCall.function.name;

  const fail = (
    error: string,
    args: Record<string, unknown>,
  ): { message: OpenAI.ChatCompletionToolMessageParam; invocation: ToolInvocation } => ({
    message: { role: 'tool', tool_call_id: callId, content: stringifyForModel({ error }) },
    invocation: { name: name as ToolName, args, result: null, error },
  });

  // 1) Разбор аргументов: модель присылает их строкой JSON (или пустую строку).
  let args: Record<string, unknown>;
  try {
    const raw = toolCall.function.arguments?.trim();
    const parsed: unknown = raw ? JSON.parse(raw) : {};
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('ожидался JSON-объект аргументов');
    }
    args = parsed as Record<string, unknown>;
  } catch (error) {
    const message = `невалидные аргументы инструмента: ${describeError(error)}`;
    log.warn('tool args invalid', { tool: name, callId });
    return fail(message, {});
  }

  // 2) Поиск инструмента среди переданных (тела реализует PROMPT 10).
  const tool = toolsByName.get(name);
  if (!tool) {
    const message = `неизвестный инструмент: ${name}`;
    log.warn('tool unknown', { tool: name, callId });
    return fail(message, args);
  }

  // 3) Исполнение. Исключение инструмента ловим и возвращаем модели как ошибку.
  try {
    const result = await tool.execute(args, ctx);
    log.debug('tool ok', { tool: name, callId });
    return {
      message: { role: 'tool', tool_call_id: callId, content: stringifyForModel(result) },
      invocation: { name: tool.name, args, result },
    };
  } catch (error) {
    const message = describeError(error);
    log.warn('tool failed', { tool: name, callId, error: message });
    return {
      message: { role: 'tool', tool_call_id: callId, content: stringifyForModel({ error: message }) },
      invocation: { name: tool.name, args, result: null, error: message },
    };
  }
}

export function createAgentRunner(deps: AgentRunnerDeps): AgentRunner {
  // Метка модели в логах — по фактическому провайдеру (LLM_PROVIDER), а не всегда openai.model:
  // иначе логи agent-компонента врут про модель во время LLM_PROVIDER=vertex (инцидент 2026-07-02,
  // мешало диагностике — логи 'run start'/'grounding gate fallback' показывали "gpt-5.4", хотя
  // фактически отвечала Gemini; строки 'llm вызов' в llm/vertex.ts модель называют верно).
  const activeModel =
    deps.config.llm.provider === 'vertex' ? deps.config.vertex.model : deps.config.openai.model;
  const log = deps.logger.child({ component: 'agent', model: activeModel });

  async function run(input: AgentRunInput): Promise<AgentRunResult> {
    const runLog = log.child({ conversationId: input.context.conversationId });

    // ДЕТЕРМИНИРОВАННЫЙ ответ о доставке (минуя LLM и галлюцинации городов). Единый chokepoint
    // обоих рантаймов: agent.run зовут и WhatsApp orchestrator, и cf-worker pipeline. Город берётся
    // ТОЛЬКО из сообщения клиента (см. core/delivery.ts). Возвращаем сразу, без tool-calls/гейта;
    // вызывающий код всё равно прогонит ответ через sanitizeClientReply.
    const deliveryReply = resolveDeliveryReply({
      userMessage: input.userMessage,
      history: input.history,
      language: input.context.language,
    });
    if (deliveryReply) {
      runLog.info('доставка: детерминированный ответ по правилу (минуя LLM)');
      return { reply: deliveryReply, toolInvocations: [] };
    }

    // ДЕТЕРМИНИРОВАННЫЙ ответ о контактах/адресе/филиалах (минуя LLM и галлюцинации адресов).
    // Единый chokepoint обоих рантаймов (как и доставка). Чистый контактный/адресный/филиальный
    // вопрос без товара/цены → канонический ответ из конфига. Инцидент 2026-07-17: бот выдумал
    // «Шевченко 114»/«Биржан Сала 395» и отверг реальный «Ескелді би, 281» (см. core/contacts.ts).
    const contactsReply = resolveContactsReply({
      userMessage: input.userMessage,
      history: input.history,
      language: input.context.language,
      config: deps.config,
    });
    if (contactsReply) {
      runLog.info('контакты: детерминированный ответ из конфига (минуя LLM)');
      return { reply: contactsReply, toolInvocations: [] };
    }

    const toolsByName = new Map<string, Tool>(input.tools.map((tool) => [tool.name, tool]));
    const toolDefs = buildToolDefs(input.tools);
    const intent = classifyIntent(input.userMessage, input.history);
    const messages = buildInitialMessages(
      input,
      intent.requiresContacts ? [contactEvidenceMessage(deps.config)] : [],
    );
    const toolInvocations: ToolInvocation[] = [];

    /**
     * Раздел 25: перед грунт-гейтом убрать из черновика запрещённую возрастную лексику. Если
     * модель её употребила — одна переформулировка через «до 18 лет» (грамматически корректно).
     * Чистый черновик пропускаем сразу (без лишнего вызова). Если переформулировка не помогла —
     * оставляем исходный текст: детерминированную замену гарантированно добьёт sanitizeClientReply.
     */
    const finalizeDraft = async (draft: string): Promise<string> => {
      if (!containsUnderageTerm(draft)) return draft;
      runLog.info('терминология: запрещённая возрастная лексика в ответе — переформулируем (раздел 25)');
      const rewritten = await reformulateUnderageDraft(
        deps.openai,
        deps.config.openai.model,
        draft,
        runLog,
      );
      if (rewritten && !containsUnderageTerm(rewritten)) return rewritten;
      runLog.warn('терминология: переформулировка не убрала слово — сработает замена санитайзера');
      return draft;
    };

    runLog.debug('run start', {
      tools: input.tools.length,
      history: input.history.length,
      hasSummary: Boolean(input.summary?.trim()),
      relevant: (input.relevant ?? []).filter((item) => item.trim().length > 0).length,
    });

    for (let iteration = 0; iteration < MAX_AGENT_ITERATIONS; iteration++) {
      const isLast = iteration === MAX_AGENT_ITERATIONS - 1;

      const params: OpenAI.ChatCompletionCreateParamsNonStreaming = {
        // Снимок на момент вызова: дальнейшие push в messages не должны менять уже
        // отправленный запрос (и делают историю вызовов читаемой для тестов/логов).
        model: deps.config.openai.model,
        messages: [...messages],
        max_completion_tokens: MAX_COMPLETION_TOKENS,
      };
      if (toolDefs.length > 0) {
        params.tools = toolDefs;
        // Кодовый force-tool барьер: предметные запросы не полагаются на tool_choice='auto'.
        params.tool_choice = nextForcedToolChoice(intent, toolInvocations, toolsByName, isLast);
      }

      const completion = await deps.openai.chat.completions.create(params);
      const message = completion.choices[0]?.message;
      if (!message) {
        throw new AgentRunnerError('модель не вернула ни одного варианта ответа');
      }

      const toolCalls = message.tool_calls ?? [];

      // Зафиксировать ход ассистента в истории сообщений (с tool_calls, если есть).
      messages.push(
        toolCalls.length > 0
          ? { role: 'assistant', content: message.content, tool_calls: toolCalls }
          : { role: 'assistant', content: message.content },
      );

      // Финальный текстовый ответ — модель больше не просит инструменты.
      if (toolCalls.length === 0) {
        runLog.debug('run done', { iteration, toolInvocations: toolInvocations.length });
        const gated = groundingGate({
          draft: await finalizeDraft(message.content ?? ''),
          intent,
          invocations: toolInvocations,
          config: deps.config,
          language: input.context.language,
          query: input.userMessage,
        });
        if (gated.fallback) {
          runLog.warn('grounding gate fallback', { reason: gated.reason });
        }
        return { reply: gated.reply, toolInvocations };
      }

      // Потолок достигнут, а модель всё ещё запрашивает инструменты (проигнорировала 'none') —
      // прекращаем во избежание бесконечного цикла и возвращаем то, что есть.
      if (isLast) {
        runLog.warn('max iterations reached with pending tool_calls', {
          iteration,
          pending: toolCalls.length,
        });
        const gated = groundingGate({
          draft: await finalizeDraft(message.content ?? ''),
          intent,
          invocations: toolInvocations,
          config: deps.config,
          language: input.context.language,
          query: input.userMessage,
        });
        return { reply: gated.reply, toolInvocations };
      }

      runLog.debug('tool round', {
        iteration,
        calls: toolCalls.map((toolCall) => toolCall.function.name),
      });

      // Параллельное исполнение всех запрошенных вызовов; результаты — в том же порядке.
      const settled = await Promise.all(
        toolCalls.map((toolCall) =>
          executeToolCall(toolCall, toolsByName, input.context, runLog),
        ),
      );
      for (const item of settled) {
        messages.push(item.message);
        toolInvocations.push(item.invocation);
      }
    }

    // Недостижимо: последняя итерация всегда возвращает результат выше. Подстраховка типов.
    return { reply: '', toolInvocations };
  }

  return { run };
}
