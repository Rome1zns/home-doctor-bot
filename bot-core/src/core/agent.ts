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

const RETRYABLE_GATE_REASONS = new Set([
  'ungrounded_price',
  'brand_price_binding',
  'ungrounded_brand_model',
  'ungrounded_availability',
  'missing_check_availability',
]);

function buildDeterministicCatalogReply(
  invocations: readonly ToolInvocation[],
  language: ToolContext['language'],
): string | null {
  for (let i = invocations.length - 1; i >= 0; i--) {
    const inv = invocations[i];
    if (!inv || inv.name !== 'check_availability' || inv.error || !inv.result || typeof inv.result !== 'object') {
      continue;
    }
    const r = inv.result as Record<string, unknown>;
    const disp = typeof r['disposition'] === 'string' ? r['disposition'] : null;
    if (!disp) continue;

    const formatRows = (raw: unknown): string => {
      if (!Array.isArray(raw)) return '';
      return raw
        .map((item) => {
          if (!item || typeof item !== 'object') return '';
          const row = item as Record<string, unknown>;
          const name = typeof row['name'] === 'string' ? row['name'] : '';
          const phrase =
            typeof row['rangePhrase'] === 'string'
              ? row['rangePhrase']
              : typeof row['pricePhrase'] === 'string'
                ? row['pricePhrase']
                : '';
          return name && phrase ? `${name}: ${phrase}` : '';
        })
        .filter(Boolean)
        .join('; ');
    };

    const itemsLine = formatRows(r['matchedItems']);
    const relatedLine = formatRows(r['relatedItems']);
    const models = Array.isArray(r['externalBrandsOrModels'])
      ? r['externalBrandsOrModels'].filter((x): x is string => typeof x === 'string').join(', ')
      : '';
    const isKz = language === 'kz';
    const rawMissing =
      isKz && Array.isArray(r['missingLabelsKz'])
        ? r['missingLabelsKz']
        : !isKz && Array.isArray(r['missingLabelsRu'])
          ? r['missingLabelsRu']
          : r['missingLabels'];
    const missing = Array.isArray(rawMissing)
      ? rawMissing.filter((x): x is string => typeof x === 'string').join(', ')
      : '';

    if (disp === 'catalog_in_stock' && itemsLine) {
      const hasRentalOnly =
        Array.isArray(r['matchedItems']) &&
        r['matchedItems'].some(
          (item) =>
            item &&
            typeof item === 'object' &&
            (item as Record<string, unknown>)['priceMode'] === 'rental_only',
        );
      if (hasRentalOnly) {
        return isKz
          ? `${itemsLine}. Жалға алу шарттары мен бағасын консультантымыз айтады — диалогты соған беремін.`
          : `${itemsLine}. По условиям и стоимости аренды подскажет наш консультант — передаю диалог ему.`;
      }
      return isKz
        ? `${itemsLine}. Кімге таңдап жатқаныңызды нақтылап айтасыз ба?`
        : `${itemsLine}. Подскажите, пожалуйста, для кого подбираете?`;
    }
    if (disp === 'category_only_escalate' && itemsLine) {
      return isKz
        ? `${itemsLine}. ${models || 'Нақты'} моделі мен бағасы бойынша консультантымыз нақтылайды — диалогты соған беремін.`
        : `${itemsLine}. По конкретной модели ${models} наличие и стоимость подскажет наш консультант — передаю диалог ему.`.replace(
            '  ',
            ' ',
          );
    }
    if (disp === 'rental_only') {
      return isKz
        ? 'Сарғаюға қарсы фотолампа тек жалға беріледі. Жалға алу шарттары мен бағасын консультантымыз айтады — диалогты соған беремін.'
        : 'Фотолампа от желтушки у нас только в аренду. По условиям и стоимости аренды подскажет наш консультант — передаю диалог ему.';
    }
    if (disp === 'partial_with_missing' && itemsLine) {
      const matchedIds = new Set(
        Array.isArray(r['matchedItems'])
          ? r['matchedItems']
              .map((item) =>
                item && typeof item === 'object' && typeof (item as Record<string, unknown>)['id'] === 'string'
                  ? ((item as Record<string, unknown>)['id'] as string)
                  : '',
              )
              .filter(Boolean)
          : [],
      );
      const filteredRelated = Array.isArray(r['relatedItems'])
        ? r['relatedItems'].filter(
            (item) =>
              !(
                item &&
                typeof item === 'object' &&
                typeof (item as Record<string, unknown>)['id'] === 'string' &&
                matchedIds.has((item as Record<string, unknown>)['id'] as string)
              ),
          )
        : [];
      const dedupedRelatedLine = formatRows(filteredRelated);
      const relatedSuffix = dedupedRelatedLine
        ? isKz
          ? ` Сондай-ақ прайста: ${dedupedRelatedLine}.`
          : ` Из смежного в прайсе: ${dedupedRelatedLine}.`
        : '';
      return isKz
        ? `${itemsLine}.${relatedSuffix} Прайста жоқ тауар (${missing || 'сұралған позиция'}) бойынша консультантымыз нақтылайды — диалогты соған беремін.`
        : `${itemsLine}.${relatedSuffix} По отсутствующей позиции (${missing || 'запрошенный товар'}) уточнит наш консультант — передаю диалог ему.`;
    }
    if (disp === 'not_in_catalog') {
      if (relatedLine) {
        return isKz
          ? `Бұл тауар прайста жоқ. Тек мына түрі бар: ${relatedLine}. Негізгі тауар бойынша консультантымыз нақтылайды — диалогты соған беремін.`
          : `Этого товара нет в нашем прайсе. В наличии есть: ${relatedLine}. По основному товару уточнит наш консультант — передаю диалог ему.`;
      }
      return isKz
        ? 'Бұл тауардың бары мен бағасын консультантымыз нақтылап береді — диалогты соған беремін.'
        : 'По наличию и стоимости этого товара подскажет наш консультант — передаю диалог ему.';
    }
  }
  return null;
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
        activeModel,
        draft,
        runLog,
      );
      if (rewritten && !containsUnderageTerm(rewritten)) return rewritten;
      runLog.warn('терминология: переформулировка не убрала слово — сработает замена санитайзера');
      return draft;
    };

    const gateDraft = async (
      rawDraft: string,
      allowRetry: boolean,
    ): Promise<{ reply: string; toolInvocations: ToolInvocation[] }> => {
      const initialDraft = await finalizeDraft(rawDraft);
      const gated = groundingGate({
        draft: initialDraft,
        intent,
        invocations: toolInvocations,
        config: deps.config,
        language: input.context.language,
        query: input.userMessage,
      });
      if (!gated.fallback) {
        return { reply: gated.reply, toolInvocations };
      }

      runLog.warn('grounding gate fallback', { reason: gated.reason, allowRetry });

      if (allowRetry && gated.reason && RETRYABLE_GATE_REASONS.has(gated.reason)) {
        // Если модель обошла check_availability — запускаем проверку по прайсу принудительно до повтора.
        const availTool = toolsByName.get('check_availability');
        if (
          availTool &&
          !toolInvocations.some((inv) => inv.name === 'check_availability' && !inv.error)
        ) {
          try {
            const result = await availTool.execute({ query: input.userMessage }, input.context);
            toolInvocations.push({
              name: 'check_availability',
              args: { query: input.userMessage },
              result,
            });
          } catch (error) {
            runLog.warn('forced check_availability before retry failed', { error });
          }
        }

        const latestAvail = [...toolInvocations]
          .reverse()
          .find((inv) => inv.name === 'check_availability' && !inv.error);
        const hintSuffix = latestAvail
          ? `\nОфициальные данные check_availability: ${stringifyForModel(latestAvail.result)}`
          : '';

        try {
          const retryCompletion = await deps.openai.chat.completions.create({
            model: activeModel,
            max_completion_tokens: MAX_COMPLETION_TOKENS,
            messages: [
              ...messages,
              {
                role: 'system',
                content:
                  `КОРРЕКЦИЯ (нарушение ${gated.reason}): твой предыдущий черновик заблокирован фильтром. ` +
                  'Перепиши ответ: используй ТОЛЬКО цены и формулировки из результата check_availability и прайса, ' +
                  'НЕ привязывай цену категории к внешнему бренду/модели в одном предложении, НЕ выдумывай бренды и НЕ ' +
                  `подтверждай наличие товаров вне прайса.${hintSuffix}`,
              },
            ],
          });
          const retryContent = retryCompletion.choices[0]?.message?.content;
          if (retryContent && retryContent.trim().length > 0) {
            const retried = groundingGate({
              draft: await finalizeDraft(retryContent),
              intent,
              invocations: toolInvocations,
              config: deps.config,
              language: input.context.language,
              query: input.userMessage,
            });
            if (!retried.fallback) {
              return { reply: retried.reply, toolInvocations };
            }
            runLog.warn('grounding gate retry failed — using deterministic fallback', {
              reason: retried.reason,
            });
          }
        } catch (retryError) {
          runLog.warn('grounding gate retry LLM call failed', { error: retryError });
        }
      }

      const deterministic = buildDeterministicCatalogReply(toolInvocations, input.context.language);
      if (deterministic) {
        return { reply: deterministic, toolInvocations };
      }
      return { reply: gated.reply, toolInvocations };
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
        model: activeModel,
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
        return await gateDraft(message.content ?? '', true);
      }

      // Потолок достигнут, а модель всё ещё запрашивает инструменты (проигнорировала 'none') —
      // прекращаем во избежание бесконечного цикла и возвращаем то, что есть.
      if (isLast) {
        runLog.warn('max iterations reached with pending tool_calls', {
          iteration,
          pending: toolCalls.length,
        });
        return await gateDraft(message.content ?? '', false);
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
