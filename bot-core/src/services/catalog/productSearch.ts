// OWNER: ПРОМТ (поиск товара) — нечёткий подбор товара по свободному тексту клиента.
//
// findProductMatches ищет товар в Supabase.products (зеркало справочника 1С, наполняется
// services/catalog/syncProducts.ts) по триграммной близости имени. Тяжёлая работа — в БД:
// SQL-функция find_product_matches(q, match_limit) поверх pg_trgm (см. scripts/applyProductsSearch.ts).
// Здесь — только вызов RPC через общий supabase-js клиент (db/client.ts) и интерпретация результата.
// Остаток/цена тут НЕ участвуют — это real-time данные 1С (CLAUDE.md/TZ §8.5); поиск даёт лишь
// КАНДИДАТОВ (ref_key), наличие подтверждает уже check_availability в 1С.

import type { SupabaseClient } from '@supabase/supabase-js';

import type { AppConfig } from '../../config/env.js';
import type { Logger } from '../../config/logger.js';
import type { InventoryProvider } from '../../domain/index.js';
import { getSupabase } from '../../db/client.js';

/** Кандидат каталога: ключ 1С, наименование и триграммный score [0..1]. */
export interface ProductMatch {
  /** Ref_Key (GUID) товара в 1С — то, что нужно для check_availability/корзины. */
  ref_key: string;
  /** Наименование (Description). */
  name: string;
  /** Близость запроса к имени [0..1]: 1 — почти точное вхождение, ниже — слабее. */
  score: number;
}

export interface ProductSearchDeps {
  config: AppConfig;
  logger?: Logger;
  /** Подменяемый клиент Supabase (для тестов). По умолчанию — общий getSupabase(config). */
  supabase?: SupabaseClient;
}

/** Количество кандидатов по умолчанию (топ-N). */
export const DEFAULT_MATCH_LIMIT = 5;

/**
 * Пороги интерпретации (эвристики, можно калибровать по реальному каталогу):
 *  - MIN_CONFIDENT: ниже — «уверенного совпадения нет» → уточнить вопрос клиенту.
 *  - CLEAR_WINNER: топ выше этого И отрыв от второго ≥ AMBIGUITY_DELTA → один явный кандидат.
 *  - AMBIGUITY_DELTA: если несколько верхних кандидатов в пределах этого зазора — неоднозначно.
 */
export const MIN_CONFIDENT = 0.2;
export const CLEAR_WINNER = 0.6;
export const AMBIGUITY_DELTA = 0.08;

export type MatchStatus = 'none' | 'confident' | 'ambiguous';

export interface MatchInterpretation {
  /** none — нет уверенного совпадения; confident — один явный; ambiguous — несколько близких. */
  status: MatchStatus;
  /** Топ-кандидат (или null, если совпадений нет вовсе). */
  top: ProductMatch | null;
  /** Кандидаты для уточняющего вопроса (при ambiguous — близкая группа; иначе — все возвращённые). */
  candidates: ProductMatch[];
}

/** Нормализация запроса на стороне приложения — для пустого/строкового guard'а (БД нормализует тоже). */
function normalizeQuery(query: string): string {
  return query.trim().replace(/\s+/g, ' ').toLowerCase();
}

/**
 * Топ-N кандидатов каталога по свободному тексту. Нечёткий поиск (pg_trgm) по наименованию;
 * регистр и лишние пробелы нормализуются. Пустой запрос → []. Результат отсортирован по убыванию score.
 */
export async function findProductMatches(
  deps: ProductSearchDeps,
  query: string,
  limit: number = DEFAULT_MATCH_LIMIT,
): Promise<ProductMatch[]> {
  const normalized = normalizeQuery(query);
  if (normalized.length === 0) return [];

  const supabase = deps.supabase ?? getSupabase(deps.config);
  const matchLimit = Math.max(1, Math.floor(limit));

  // Клиент Supabase намеренно нетипизирован (db/client.ts), поэтому .rpc() возвращает any —
  // типизируем результат на границе, чтобы дальше работать со строгими типами.
  const { data, error } = (await supabase.rpc('find_product_matches', {
    q: query,
    match_limit: matchLimit,
  })) as { data: Array<Record<string, unknown>> | null; error: { message: string } | null };
  if (error) {
    throw new Error(`find_product_matches RPC: ${error.message}`);
  }

  const rows = Array.isArray(data) ? data : [];
  const matches: ProductMatch[] = rows.map((row) => ({
    ref_key: String(row.ref_key),
    name: String(row.name),
    score: Number(row.score),
  }));
  deps.logger?.debug?.('findProductMatches', { query: normalized, found: matches.length });
  return matches;
}

/**
 * Классифицировать результат поиска для диалога: уверенное совпадение / неоднозначность / нет.
 * Чистая функция (без БД) — тестируется отдельно. Используется ядром, чтобы решить: подставить
 * товар сразу, задать уточняющий вопрос со списком или сказать «уточните, пожалуйста».
 */
export function interpretMatches(matches: readonly ProductMatch[]): MatchInterpretation {
  if (matches.length === 0) {
    return { status: 'none', top: null, candidates: [] };
  }
  const sorted = [...matches].sort((a, b) => b.score - a.score);
  const top = sorted[0]!;

  if (top.score < MIN_CONFIDENT) {
    // Лучшее совпадение слишком слабое — считаем, что уверенного нет (уточнить вопрос клиенту).
    return { status: 'none', top, candidates: sorted };
  }

  const second = sorted[1];
  const clearWinner = top.score >= CLEAR_WINNER && (second === undefined || top.score - second.score >= AMBIGUITY_DELTA);
  if (clearWinner) {
    return { status: 'confident', top, candidates: [top] };
  }

  // Неоднозначно: группа кандидатов в пределах AMBIGUITY_DELTA от лидера — для уточняющего вопроса.
  const close = sorted.filter((m) => top.score - m.score <= AMBIGUITY_DELTA && m.score >= MIN_CONFIDENT);
  return { status: 'ambiguous', top, candidates: close.length > 0 ? close : sorted };
}

/**
 * Порт резолвера товара для шва бота (core/tools.ts): по свободному тексту клиента → интерпретация
 * (none / ambiguous / confident) с топ-кандидатом и группой для уточнения. Реализация скрыта за
 * портом, чтобы инструмент не зависел ни от Supabase, ни от режима 1С (только тип импортируется в core).
 */
export interface ProductResolver {
  resolve(query: string, limit?: number): Promise<MatchInterpretation>;
}

export interface ProductResolverDeps {
  config: AppConfig;
  logger?: Logger;
  /** Источник кандидатов для mock-режима: каталог инвентаря (ref_key = id mock-каталога). */
  inventory: Pick<InventoryProvider, 'findProducts'>;
}

/**
 * Резолвер по ONE_C_MODE (как selectInventory в композиционном корне):
 *  - live → нечёткий поиск по Supabase.products (pg_trgm, findProductMatches);
 *  - mock → кандидаты из каталога инвентаря (ref_key совпадают с тем, что понимает checkAvailability).
 * В обоих случаях интерпретация — общая чистая interpretMatches.
 */
export function createProductResolver(deps: ProductResolverDeps): ProductResolver {
  if (deps.config.oneC.mode === 'live') {
    return {
      resolve: async (query, limit = DEFAULT_MATCH_LIMIT) =>
        interpretMatches(await findProductMatches({ config: deps.config, logger: deps.logger }, query, limit)),
    };
  }
  // mock: равный score → несколько совпадений трактуются как ambiguous (бот уточняет, не угадывает),
  // одно — confident. Точное ранжирование тут не нужно: mock-режим — для оффлайн-сценариев.
  return {
    async resolve(query, limit = DEFAULT_MATCH_LIMIT) {
      const products = await deps.inventory.findProducts(query);
      const matches: ProductMatch[] = products
        .slice(0, Math.max(1, Math.floor(limit)))
        .map((p) => ({ ref_key: p.id, name: p.name, score: 1 }));
      return interpretMatches(matches);
    },
  };
}
