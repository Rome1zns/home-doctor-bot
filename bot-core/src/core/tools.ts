// OWNER: PROMPT 10 (Инструменты модели) — реализация. Сигнатура фабрики/портов заморожена.
//
// createTools — список инструментов (function calling, ARCHITECTURE §4), привязанных к сервисам
// через ЗАМЫКАНИЕ (сервисы НЕ в ToolContext). Жёсткие правила страхуются в КОДЕ, не в промпте:
//   • knowledge_search отдаёт модели {answer, kbChunks} — sources вырезаются (не утекают клиенту);
//   • наличие/цена — ТОЛЬКО из check_availability (1С), модель не выдумывает остатки;
//   • find_analog — та же категория, только доступные, максимум 2 варианта.
// Аргументы валидируются zod; на кривых args execute бросает — агент вернёт {error} модели.

import { z } from 'zod';
import type { Logger } from '../config/logger.js';
import type {
  CartService,
  ConversationService,
  EscalationService,
  EventType,
  InventoryProvider,
  KnowledgeService,
  Tool,
  ToolContext,
  ToolResult,
} from '../domain/index.js';
import { ESCALATION_REASONS } from '../domain/index.js';
// Типы шва наличия/резолвера (значения не импортируем — слой core не зависит от services по коду):
import type { OneCAvailability } from '../services/inventory/onec.js';
import type { CategoryPriceRange, RetailPriceResult } from '../services/inventory/priceSnapshot.js';
import type { ProductResolver } from '../services/catalog/productSearch.js';
import {
  DEFAULT_KNOWLEDGE_COSINE_THRESHOLD,
  DEFAULT_KNOWLEDGE_TOP_K,
  sanitizeToolText,
} from './guardrails.js';
import { buildPricePhrase } from './pricePhrases.js';
import {
  formatEntryPricePhrase,
  formatEntryRangeOnly,
  lookupPriceCatalog,
  sanitizeExternalKnowledgeText,
  type CatalogEntry,
} from './priceCatalog.js';
import { anyCandidateMatchesModel, productIdentityMatches } from './productIdentity.js';

export interface ToolsDeps {
  knowledge: KnowledgeService;
  /**
   * Инвентарь = порт InventoryProvider (заморожен) + расширение OneCAvailability (checkAvailability
   * по 4 розничным складам). На live — OneCInventory, на mock — MockInventory (оба реализуют оба).
   */
  inventory: InventoryProvider & OneCAvailability;
  /** Резолвер товара по свободному тексту (Supabase pg_trgm на live / каталог инвентаря на mock). */
  productSearch: ProductResolver;
  cart: CartService;
  escalation: EscalationService;
  conversations: ConversationService;
  logger: Logger;
}

/** Сколько товаров максимум возвращаем модели на проверку наличия. */
const MAX_AVAILABILITY_RESULTS = 5;
/** Сколько аналогов максимум отдаём модели, чтобы не превращать ответ в прайс-лист. */
const MAX_ANALOG_RESULTS = 2;
/** Потолок результата knowledge_search (защита от раздувания контекста: результат шлётся
 *  модели на каждой итерации агента — без капа большой ответ LightRAG душит бюджет токенов). */
const MAX_KB_CHUNKS = 6;
const MAX_KB_CHUNK_CHARS = 600;
const MAX_KB_ANSWER_CHARS = 1500;

/** Усечь строку до лимита символов (по границе, без многоточия — для модели достаточно). */
function truncate(text: string, maxChars: number): string {
  return text.length > maxChars ? text.slice(0, maxChars) : text;
}

/**
 * Выключена ли фича цены (аварийный выключатель PRICE_ENABLED=false). Держать в синхроне с
 * isPriceFeatureEnabled в services/inventory/priceSnapshot.ts — здесь дубль одной строки, потому
 * что core не импортирует ЗНАЧЕНИЯ из services (см. комментарий у импортов выше). При выключенной
 * фиче маркер priceMissing НЕ ставится — полный возврат к поведению «бот цену не называет».
 */
function priceFeatureEnabled(): boolean {
  return (process.env.PRICE_ENABLED ?? 'true').trim().toLowerCase() !== 'false';
}

/**
 * Канонические подсказки модели для ответа клиенту по наличию (диспозиция check_availability).
 * Формулировки фиксированы (CLAUDE.md §6), приватность жёсткая (CLAUDE.md §0/раздел задачи):
 * клиенту НИКОГДА не называть точный остаток/количество, склад, код или GUID товара. Цена
 * разрешена ТОЛЬКО из pricePhrase (розничная из 1С, без скидок). Сотрудник для клиента — только
 * «консультант» (слово «менеджер» — табу).
 */
function availabilityHint(
  status: 'in_stock' | 'out_of_stock' | 'unknown',
  pricePhrase: string | null,
): string {
  if (status === 'in_stock') {
    if (pricePhrase !== null) {
      return (
        `Товар есть в наличии. Розничная цена: ${pricePhrase} (без скидок). Ответь МАКСИМАЛЬНО ` +
        'коротко, как живой продавец: «Да» + цену РОВНО как указано (не пересчитывай, других чисел ' +
        'не называй) + ОДИН уточняющий вопрос (для кого / какая задача). «Да, есть в наличии» — ' +
        'допустимо, но «Да» короче и лучше. НЕ перечисляй виды и НЕ объясняй устройство — клиент не ' +
        'просил лекцию. НЕ называй остаток, склад, код или идентификатор.'
      );
    }
    return (
      'Товар есть в наличии, цену подтвердить не удалось. Ответь МАКСИМАЛЬНО коротко: «Да» + ОДИН ' +
      'уточняющий вопрос. «Да, есть в наличии» — допустимо. Цену НЕ называй, НЕ выдумывай и НЕ ' +
      'обещай уточнить. САМ консультанту не передавай — система выполнит передачу автоматически. ' +
      'НЕ перечисляй виды и НЕ объясняй устройство. НЕ называй остаток, склад, код или идентификатор.'
    );
  }
  if (status === 'out_of_stock') {
    return (
      'Товара сейчас нет в наличии. Ответь: «Сейчас нет в наличии.» + предложи аналог (find_analog) ' +
      '+ ОДИН уточняющий вопрос. Цену этого товара не называй. НЕ перечисляй виды и НЕ объясняй ' +
      'устройство. НЕ называй остаток, склад, код или идентификатор. Консультанту по этому НЕ передавай.'
    );
  }
  return (
    'Наличие подтвердить не удалось. Не утверждай «есть»/«нет» и не называй цену. НЕ обещай ' +
    '«уточню и вернусь» и САМ консультанту НЕ передавай (система выполнит её автоматически). ' +
    'Ответь по сути о товаре максимально коротко — без лекции и без перечисления видов — и задай ' +
    'ОДИН уточняющий вопрос для подбора; предложи уточнить наличие/цену при оформлении.'
  );
}

/**
 * Подсказка для «товар не определён уверенно» (резолвер не нашёл явного совпадения): уточнить
 * запрос у клиента. Запрещены фразы «не нашёл в базе/системе» (CLAUDE.md §0) — только уточнение.
 */
const NOT_FOUND_HINT =
  'Не удалось точно определить товар по запросу. Задай клиенту короткий уточняющий вопрос — что ' +
  'именно нужно (тип изделия, бренд, назначение). НЕ говори «не нашёл в базе/системе» и не называй ' +
  'цену. После уточнения отвечай и помогай сам — консультанту по этому НЕ передавай.';

/**
 * Подсказка для неоднозначного запроса. С диапазоном цен (клиент назвал категорию, товары есть в
 * наличии) — «Да, есть» + диапазон + предложение уточнить модель; без диапазона — уточняющий
 * вопрос с вариантами по названию (без цены/кода).
 */
function ambiguousHint(names: readonly string[], pricePhrase: string | null = null): string {
  if (pricePhrase !== null) {
    return (
      'Под запрос подходит несколько товаров, они ЕСТЬ в наличии. Ответь МАКСИМАЛЬНО коротко, как ' +
      'живой продавец: если спрашивали цену — назови диапазон РОВНО так: ' +
      `${pricePhrase} (розничные, без скидок) + ОДИН уточняющий вопрос; если спрашивали наличие — ` +
      '«Да» + диапазон + ОДИН вопрос. Цену называй ПЕРВОЙ, не заставляй вытягивать. Варианты по ' +
      `названию (максимум 2–3): ${names.join('; ')}. НЕ перечисляй характеристики, виды и НЕ ` +
      'называй остаток, склад или коды. Без объяснений о чём не спрашивали.'
    );
  }
  return (
    'Под запрос подходит несколько разных товаров — не угадывай. Задай клиенту короткий ' +
    `уточняющий вопрос с вариантами по названию (без цены, остатка, склада и кода): ${names.join('; ')}.`
  );
}

/** Уникальные названия товаров (по нормализованному имени) — для списка вариантов клиенту. */
function uniqueNames(names: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const name of names) {
    const key = name.trim().toLowerCase();
    if (key.length === 0 || seen.has(key)) continue;
    seen.add(key);
    out.push(name.trim());
  }
  return out;
}

/** Провалидировать аргументы zod-схемой; на ошибке бросить осмысленное RU-сообщение. */
function validate<T>(schema: z.ZodType<T>, args: Record<string, unknown>, toolName: string): T {
  const cleanedArgs =
    args && typeof args === 'object' && !Array.isArray(args)
      ? Object.fromEntries(Object.entries(args).filter(([, v]) => v !== null))
      : args;
  const parsed = schema.safeParse(cleanedArgs);
  if (!parsed.success) {
    const detail = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('; ');
    throw new Error(`${toolName}: неверные аргументы: ${detail}`);
  }
  return parsed.data;
}

function redactCartForModel(cart: {
  conversationId: string;
  items: {
    productRef: string;
    name: string;
    qty: number;
    params?: Record<string, unknown>;
  }[];
}): Record<string, unknown> {
  return {
    conversationId: cart.conversationId,
    items: cart.items.map((item) => ({
      productRef: item.productRef,
      name: sanitizeToolText(item.name),
      qty: item.qty,
      ...(item.params ? { params: item.params } : {}),
    })),
    pricingHidden: true,
    instruction:
      'Суммы позиций корзины не показываются. Цену клиенту называй ТОЛЬКО из результата check_availability текущего хода (pricePhrase). Сам по себе вопрос о цене — НЕ повод передавать диалог через escalate_to_manager (передача только если клиент сам просит или дошло до оформления). Никаких сумм/Итого из корзины клиенту.',
  };
}

function serializeCatalogEntry(entry: CatalogEntry, language: ToolContext['language']) {
  return {
    id: entry.id,
    name: language === 'kz' ? entry.nameKz : entry.name,
    priceMode: entry.priceMode,
    minPrice: entry.minPrice,
    maxPrice: entry.maxPrice,
    keywords: [...entry.keywords],
    ...(entry.exactPrices ? { exactPrices: [...entry.exactPrices] } : {}),
    ...(entry.unit ? { unit: language === 'kz' ? entry.unit.kz : entry.unit.ru } : {}),
    ...(entry.allowedBrands ? { allowedBrands: [...entry.allowedBrands] } : {}),
    rangePhrase: formatEntryRangeOnly(entry, language),
    pricePhrase: formatEntryPricePhrase(entry, language),
  };
}

function buildCatalogClientHint(
  lookup: ReturnType<typeof lookupPriceCatalog>,
  query: string,
  language: ToolContext['language'],
): string {
  const matchedSummary = lookup.matchedItems
    .map((entry) => {
      const label = language === 'kz' ? entry.nameKz : entry.name;
      return `${label}: ${formatEntryPricePhrase(entry, language)}`;
    })
    .join('; ');
  const relatedSummary = lookup.relatedItems
    .map((entry) => {
      const label = language === 'kz' ? entry.nameKz : entry.name;
      return `${label}: ${formatEntryPricePhrase(entry, language)}`;
    })
    .join('; ');

  if (lookup.status === 'matched') {
    const hasRentalOnly = lookup.matchedItems.some((e) => e.priceMode === 'rental_only');
    if (hasRentalOnly) {
      return (
        `Позиции найдены в официальном прайсе: ${matchedSummary}. ` +
        'ВАЖНО: для фотолампы от желтушки продажной цены нет — напиши «Фотолампа от желтушки у нас только в аренду», ' +
        'НИКАКИХ цен для неё не называй и скажи, что условия аренды подскажет наш консультант — передаём диалог ему. ' +
        'Для остальных позиций назови точную цену/диапазон из прайса.'
      );
    }
    return (
      `Позиции найдены в официальном прайсе: ${matchedSummary}. ` +
      'Ответь коротко: назови цену/диапазон РОВНО из прайса (для колясок/ходунков/тростей по умолчанию ' +
      'общий диапазон; конкретные цены перечисляй, если клиент просит варианты; для позиций «от ...» ' +
      'верхнюю границу НЕ выдумывай). Внешние бренды/модели не называй.'
    );
  }
  if (lookup.status === 'matched_with_external_model') {
    const models = lookup.externalBrandsOrModels.join(', ');
    return (
      `В прайсе указана только общая категория без брендов/моделей: ${matchedSummary}. ` +
      `Клиент спрашивает про конкретную модель/бренд (${models}), которой нет в прайсе. ` +
      'ПРАВИЛО: назови ТОЛЬКО общий диапазон категории (отдельным предложением, БЕЗ привязки к бренду/модели), ' +
      `и отдельным предложением скажи, что по конкретной модели ${models} наличие и точную стоимость уточнит ` +
      'наш консультант — диалог передаётся консультанту.'
    );
  }
  if (lookup.status === 'rental_only') {
    return (
      'Фотолампа от желтушки ТОЛЬКО в аренду — продажной цены в прайсе нет. ' +
      'Ответь строго: «Фотолампа от желтушки у нас только в аренду», НИКАКИХ цен не называй и скажи, ' +
      'что условия и стоимость аренды подскажет наш консультант — передаём диалог ему.'
    );
  }
  if (lookup.status === 'partial_with_missing') {
    const missing = (language === 'kz' ? lookup.missingLabelsKz : lookup.missingLabels).join(', ');
    const relatedNote = relatedSummary
      ? ` Из смежного в прайсе есть: ${relatedSummary} (назови только их, не путая с отсутствующим товаром).`
      : '';
    return (
      `В запросе есть позиции из прайса (${matchedSummary}) И отсутствующий товар (${missing}).${relatedNote} ` +
      'Назови точные цены только по найденным позициям; по отсутствующему товару НЕ говори «есть в наличии» и НЕ ' +
      'придумывай цену — передай вопрос консультанту.'
    );
  }
  // not_in_catalog
  const what = (language === 'kz' ? lookup.missingLabelKz : lookup.missingLabel) ?? query;
  if (relatedSummary) {
    return (
      `Товара «${what}» в официальном прайсе НЕТ. В наличии из смежного есть только: ${relatedSummary}. ` +
      'ПРАВИЛО: НЕ говори «Да, есть в наличии» на сам запрос и НЕ выдумывай на него цену! ' +
      `Честно скажи отдельным предложением, что этого товара нет в прайсе, и отдельным предложением назови смежную позицию с ценой из прайса (${relatedSummary}), ` +
      'а затем скажи, что по наличию и подбору поможет наш консультант — передаём диалог ему.'
    );
  }
  return (
    `Товара «${what}» в официальном прайсе НЕТ. НЕ говори «Да, есть в наличии» и НЕ выдумывай цену! ` +
    'Честно скажи, что по наличию и цене этого товара сориентирует наш консультант — передаём диалог ему.'
  );
}

export function createTools(deps: ToolsDeps): Tool[] {
  deps.logger.debug('createTools', { count: 9 });

  /** Событие воронки best-effort: аналитика не должна ронять результат инструмента. */
  async function safeEvent(
    ctx: ToolContext,
    type: EventType,
    payload?: Record<string, unknown>,
  ): Promise<void> {
    try {
      await deps.conversations.logEvent(ctx.conversationId, type, payload);
    } catch (error) {
      ctx.logger.debug('logEvent из инструмента не выполнен', { type, error });
    }
  }

  const paramsSchema = z.record(z.unknown()).optional();

  const tools: Tool[] = [
    {
      name: 'knowledge_search',
      description:
        'Поиск описательной информации о товарах и компании (назначение, как выбрать, уход, общие факты). ' +
        'НЕ используется для цен и остатков — цены строго через check_availability и прайс.',
      parameters: {
        type: 'object',
        properties: { query: { type: 'string', description: 'Вопрос о товаре или компании' } },
        required: ['query'],
      },
      async execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
        const { query } = validate(z.object({ query: z.string().min(1) }), args, 'knowledge_search');
        try {
          const kb = await deps.knowledge.query(query, {
            topK: DEFAULT_KNOWLEDGE_TOP_K,
            cosineThreshold: DEFAULT_KNOWLEDGE_COSINE_THRESHOLD,
          });
          if (kb.sources && kb.sources.length > 0) {
            ctx.logger.info('knowledge_search sources', { sources: kb.sources });
          }
          const cleanAnswer = truncate(
            sanitizeToolText(sanitizeExternalKnowledgeText(kb.answer ?? '')),
            MAX_KB_ANSWER_CHARS,
          );
          const cleanChunks = (kb.chunks ?? [])
            .slice(0, MAX_KB_CHUNKS)
            .map((chunk) =>
              truncate(sanitizeToolText(sanitizeExternalKnowledgeText(chunk)), MAX_KB_CHUNK_CHARS),
            )
            .filter((chunk) => chunk.length > 0);
          return {
            found: cleanAnswer.length > 0 || cleanChunks.length > 0,
            answer: cleanAnswer,
            kbChunks: cleanChunks,
          };
        } catch (error) {
          ctx.logger.warn('knowledge_search failed', { error });
          return { found: false, answer: '', kbChunks: [] };
        }
      },
    },
    {
      name: 'check_availability',
      description:
        'Проверить наличие и официальную цену товара/категории в магазине. ' +
        'Обязательно вызывай на любой вопрос о цене, наличии или конкретной модели.',
      parameters: {
        type: 'object',
        properties: { query: { type: 'string', description: 'Название категории, товара или модели' } },
        required: ['query'],
      },
      async execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
        const { query } = validate(z.object({ query: z.string().min(1) }), args, 'check_availability');
        const lookup = lookupPriceCatalog(query);
        const matchedItems = lookup.matchedItems.map((e) => serializeCatalogEntry(e, ctx.language));
        const relatedItems = lookup.relatedItems.map((e) => serializeCatalogEntry(e, ctx.language));

        await safeEvent(ctx, 'availability_checked', {
          found: lookup.matchedItems.length > 0,
          query,
          status: lookup.status,
        });

        const disposition =
          lookup.status === 'matched'
            ? 'catalog_in_stock'
            : lookup.status === 'matched_with_external_model'
              ? 'category_only_escalate'
              : lookup.status;

        const localizedMissingLabels =
          ctx.language === 'kz' ? lookup.missingLabelsKz : lookup.missingLabels;

        return {
          found: lookup.matchedItems.length > 0,
          available: lookup.status === 'matched' || lookup.status === 'matched_with_external_model',
          disposition,
          matchedItems,
          relatedItems,
          missingLabels: localizedMissingLabels,
          missingLabelsRu: lookup.missingLabels,
          missingLabelsKz: lookup.missingLabelsKz,
          missingKeywords: lookup.missingKeywords,
          externalBrandsOrModels: lookup.externalBrandsOrModels,
          requiresConsultantHandoff: lookup.requiresConsultantHandoff,
          handoffSubject: lookup.missingLabel ?? query,
          clientHint: buildCatalogClientHint(lookup, query, ctx.language),
        };
      },
    },
    {
      name: 'find_analog',
      description:
        'Подобрать аналог из той же категории, если основного товара нет. Возвращает только ' +
        'доступные (в наличии) аналоги из 1С. Цену не возвращает — цену аналога бери из ' +
        'check_availability.',
      parameters: {
        type: 'object',
        properties: { product: { type: 'string', description: 'Товар, к которому нужен аналог' } },
        required: ['product'],
      },
      async execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
        const { product } = validate(z.object({ product: z.string().min(1) }), args, 'find_analog');
        const matches = await deps.inventory.findProducts(product);
        const base = matches[0];
        if (!base) {
          await safeEvent(ctx, 'analog_offered', { found: false });
          return { analogs: [] };
        }
        const candidates = await deps.inventory.listByCategory(base.category);
        const analogs: { productRef: string; name: string; available: true }[] = [];
        for (const candidate of candidates) {
          if (candidate.id === base.id) continue;
          // Розничное наличие — тот же источник, что check_availability (а НЕ суммарный остаток по
          // всем складам из getStock): иначе аналог с остатком только на опт-складе ушёл бы как «есть».
          const { status } = await deps.inventory.checkAvailability(candidate.id);
          if (status !== 'in_stock') continue;
          analogs.push({
            productRef: candidate.id,
            name: sanitizeToolText(candidate.name),
            available: true,
          });
        }
        await safeEvent(ctx, 'analog_offered', { count: analogs.length });
        return { analogs: analogs.slice(0, MAX_ANALOG_RESULTS) };
      },
    },
    {
      name: 'cart_add',
      description:
        'Добавить товар в корзину или увеличить количество. Цену сюда не передавай (суммы корзины ' +
        'клиенту не показываются). params — уточнённые параметры (размер и т.п.).',
      parameters: {
        type: 'object',
        properties: {
          productRef: { type: 'string', description: 'Идентификатор/артикул товара в 1С' },
          qty: { type: 'integer', description: 'Количество (≥1)' },
          params: { type: 'object', description: 'Уточнённые параметры позиции' },
        },
        required: ['productRef', 'qty'],
      },
      async execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
        const input = validate(
          z.object({
            productRef: z.string().min(1),
            qty: z.number().int().positive(),
            params: paramsSchema,
          }),
          args,
          'cart_add',
        );
        const cart = await deps.cart.addItem(ctx.conversationId, input);
        await safeEvent(ctx, 'cart_updated', { productRef: input.productRef, qty: input.qty });
        return redactCartForModel(cart);
      },
    },
    {
      name: 'cart_view',
      description: 'Показать текущую корзину диалога (позиции и количество).',
      parameters: { type: 'object', properties: {}, required: [] },
      async execute(_args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
        return redactCartForModel(await deps.cart.viewCart(ctx.conversationId));
      },
    },
    {
      name: 'cart_update',
      description: 'Изменить количество или параметры позиции в корзине. qty=0 — удалить позицию.',
      parameters: {
        type: 'object',
        properties: {
          productRef: { type: 'string', description: 'Артикул позиции в корзине' },
          qty: { type: 'integer', description: 'Новое количество (0 — удалить)' },
          params: { type: 'object', description: 'Новые параметры позиции' },
        },
        required: ['productRef'],
      },
      async execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
        const input = validate(
          z.object({
            productRef: z.string().min(1),
            qty: z.number().int().min(0).optional(),
            params: paramsSchema,
          }),
          args,
          'cart_update',
        );
        const cart = await deps.cart.updateItem(ctx.conversationId, input);
        await safeEvent(ctx, 'cart_updated', { productRef: input.productRef, qty: input.qty });
        return redactCartForModel(cart);
      },
    },
    {
      name: 'build_order_summary',
      description:
        'Сформировать сводку заказа (состав и количество) для консультанта. Вызывай на этапе ' +
        'оформления, затем передай диалог консультанту через escalate_to_manager (reason=checkout).',
      parameters: { type: 'object', properties: {}, required: [] },
      async execute(_args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
        const summary = await deps.cart.buildOrderSummary(ctx.conversationId);
        await safeEvent(ctx, 'order_summary_built', {
          items: summary.items.length,
          total: summary.total,
        });
        return {
          orderId: summary.orderId,
          ...redactCartForModel(summary),
          internalOnly: true,
          instruction:
            'Сводка заказа сформирована для консультанта. Клиенту не показывай служебный текст и суммы сводки.',
        };
      },
    },
    {
      name: 'save_client_info',
      description:
        'Сохранить данные клиента (телефон/город), которые он сообщил. Нужно хотя бы одно поле. ' +
        'ИМЯ клиента сюда НЕ передавай — оно берётся системой из профиля канала (WhatsApp/Instagram).',
      parameters: {
        type: 'object',
        properties: {
          phone: { type: 'string', description: 'Телефон' },
          city: { type: 'string', description: 'Город' },
        },
        required: [],
      },
      async execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
        const patch = validate(
          z
            .object({
              phone: z.string().min(1).optional(),
              city: z.string().min(1).optional(),
            })
            .refine((value) => value.phone ?? value.city, {
              message: 'нужно указать хотя бы одно поле (phone/city)',
            }),
          args,
          'save_client_info',
        );
        // Имя клиента намеренно НЕ сохраняется через инструмент: произвольная строка от LLM
        // становилась источником фантомных клиентов в уведомлениях эскалации. Имя для уведомления
        // система берёт сама из канального сигнала (pushName WhatsApp / имя профиля Instagram).
        await deps.conversations.updateClient(ctx.clientId, patch);
        const fields = Object.keys(patch);
        await safeEvent(ctx, 'client_info_saved', { fields });
        return { saved: true, fields };
      },
    },
    {
      name: 'escalate_to_manager',
      description:
        'Передать диалог живому консультанту. Вызывай в случаях: (1) клиент САМ просит ' +
        'связать с консультантом (reason=manual); (2) покупка/оформление заказа — оплата, чек, ' +
        'оформление доставки, бронь (reason=checkout); (3) товара нет в наличии, нет в каталоге или ' +
        'в базе знаний нет информации для точного ответа клиенту (reason=out_of_scope). ' +
        'Перед вызовом по возможности укажи ГОРОД клиента (телефон НЕ спрашивай — он уже известен). ' +
        'Коротко заполни, чем интересовался клиент и с каким вопросом — это уйдёт консультанту. ' +
        'После передачи бот по диалогу молчит.',
      parameters: {
        type: 'object',
        properties: {
          reason: {
            type: 'string',
            enum: [...ESCALATION_REASONS],
            description: 'Причина передачи консультанту',
          },
          interest: {
            type: 'string',
            description: 'Чем интересовался клиент (товары/темы), коротко — для консультанта',
          },
          question: {
            type: 'string',
            description: 'С каким вопросом обратился / что нужно, коротко — для консультанта',
          },
          city: {
            type: 'string',
            description: 'Город клиента, если известен из переписки (для консультанта)',
          },
        },
        required: ['reason'],
      },
      async execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
        const { reason, interest, question, city } = validate(
          z.object({
            reason: z.enum(ESCALATION_REASONS),
            interest: z.string().optional(),
            question: z.string().optional(),
            city: z.string().optional(),
          }),
          args,
          'escalate_to_manager',
        );
        // ctx.from — идентификатор клиента из переписки (для LID-чата «…@lid»). Он уходит
        // консультанту как КЛЮЧ резолва: Baileys по нему достанет реальный номер (senderPn) и имя.
        // Город/суть собирает модель (interest/question/city); телефон у клиента НЕ спрашиваем.
        // ctx.channel — канал-источник клиента: уходит в уведомление строкой «Канал: WhatsApp/Instagram».
        await deps.escalation.escalate({
          conversationId: ctx.conversationId,
          reason,
          context: { phone: ctx.from, interest, question, city, channel: ctx.channel },
        });
        return { escalated: true };
      },
    },
  ];

  return tools;
}
