// OWNER: фикс production-инцидента 2026-07-02 «Omron M2 → ингалятор + чужая цена».
//
// ПРОБЛЕМА. Резолвер товара (services/catalog/productSearch.ts + SQL find_product_matches)
// привязывает запрос клиента к позиции 1С ТОЛЬКО по триграммной близости НАЗВАНИЯ — без проверки,
// что найденный товар совпадает с запрошенным по КАТЕГОРИИ/МОДЕЛИ. Из-за общих брендов (Omron
// делает и тонометры, и ингаляторы) не оказавшаяся в каталоге модель молча подменяется ближайшим
// соседом по имени, и его РЕАЛЬНАЯ цена/наличие приписываются запросу («тонометр Omron M2» → цена
// ингалятора Omron). Ни check_availability, ни grounding-гейт, ни detectPriceHandoff этого не ловят:
// они проверяют лишь ЧИСЛО цены, но не ЛИЧНОСТЬ товара.
//
// РЕШЕНИЕ. Детерминированный гард СООТВЕТСТВИЯ ЛИЧНОСТИ ТОВАРА, общий для трёх слоёв:
//   • check_availability (core/tools.ts)  — не отдавать чужую цену/наличие (→ not_found);
//   • groundingGate (core/guardrails.ts)  — не пропускать чужую цену/наличие в ответ клиенту;
//   • detectPriceHandoff (core/priceHandoff.ts) — передать консультанту (цену дать не смогли).
//
// Чистый модуль слоя core (не импортирует services — как guardrails). Небольшой дубль морфо-
// совпадения из services/inventory/categoryMatch.ts оправдан независимостью слоя (тот же приём, что
// у priceFeatureEnabled в tools.ts): core не тянет ЗНАЧЕНИЯ из services.
//
// ДВЕ независимые проверки, срабатывает ЛЮБАЯ (несовпадение → «это другой товар»):
//   1) МОДЕЛЬ — если в запросе есть токен модели (латиница+цифра: m2, m3, rs2, bm27, ne-c102,
//      wa-33, wn-118…), он ОБЯЗАН присутствовать в названии найденного товара; иначе это др. модель.
//   2) КАТЕГОРИЯ — если в запросе названа известная категория (тонометр/ингалятор/…), а первое
//      слово названия товара — ДРУГАЯ известная категория, это др. тип. Неизвестная категория
//      товара (имя начинается с бренда, напр. «Omron CompAir») конфликтом НЕ считается —
//      консервативно, чтобы не глушить легитимные ответы с бренд-первыми названиями.

/** Минимальная длина стема для морфо-совпадения (как в services/inventory/categoryMatch.ts). */
const MIN_STEM = 4;

/**
 * Словарь категорий: каноническое имя → формы/синонимы (нормализованные, lower). И формы запроса
 * клиента, и первые слова названий товаров сверяются с этими терминами морфологически. Расширяется
 * PR'ом. Держим тут (core), т.к. гард нужен в трёх core-модулях; синхронизировать с
 * CATEGORY_SYNONYMS в services/inventory/categoryMatch.ts при изменениях.
 */
const CATEGORY_LEXICON: ReadonlyArray<readonly [string, readonly string[]]> = [
  ['тонометр', ['тонометр']],
  ['ингалятор', ['ингалятор', 'небулайзер']],
  ['пульсоксиметр', ['пульсоксиметр', 'оксиметр']],
  ['глюкометр', ['глюкометр']],
  ['термометр', ['термометр', 'градусник']],
  ['корсет', ['корсет']],
  ['бандаж', ['бандаж']],
  ['ортез', ['ортез']],
  ['коляска', ['коляска', 'кресло-коляска', 'кресло']],
  ['костыль', ['костыль']],
  ['трость', ['трость']],
  ['ходунки', ['ходунки', 'роллатор', 'ролятор']],
  ['стелька', ['стелька']],
  ['грелка', ['грелка']],
  ['аппликатор', ['аппликатор']],
  ['ирригатор', ['ирригатор']],
  ['массажер', ['массажер', 'массажёр']],
  ['трикотаж', ['трикотаж', 'чулки', 'чулок', 'гольфы', 'колготки']],
  // Категория «Подарки и аксессуары для врачей» — небьющиеся термины (не конфликтуют
  // с медизделиями по первому слову названия). Опциональные «ручка»/«носок» осознанно
  // НЕ внесены: у них есть коллизии («ручка для костылей», компрессионные носки) —
  // бот всё равно находит их через knowledge_search, а цену по ним уточнит консультант.
  ['брелок', ['брелок']],
  ['блокнот', ['блокнот']],
  ['кружка', ['кружка', 'термокружка']],
  ['футболка', ['футболка']],
  ['брошь', ['брошь', 'броши']],
  ['браслет', ['браслет']],
  ['кулон', ['кулон']],
];

/** Нормализация (lower, без кавычек, схлопнутые пробелы) — как categoryMatch.normalizeName. */
function normalize(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[«»"'’„“”]/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
}

/** Первое слово нормализованного текста. Дефис — часть слова («кресло-коляска» цельное). */
function firstWord(normalized: string): string {
  const match = /^[\p{L}\p{N}-]+/u.exec(normalized);
  return match ? match[0] : '';
}

/**
 * Русская морфология без библиотек (дубль services/inventory/categoryMatch.ts:morphMatch): слова —
 * формы друг друга, если общий префикс ≥ max(MIN_STEM, min(len)−1). Ловит падежи/число, отсекает
 * ложные короткие совпадения и разные слова одной длины.
 */
function morphMatch(a: string, b: string): boolean {
  if (a.length < MIN_STEM || b.length < MIN_STEM) return false;
  const required = Math.max(MIN_STEM, Math.min(a.length, b.length) - 1);
  if (a.length < required || b.length < required) return false;
  for (let i = 0; i < required; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/** Каноническая категория слова (по лексикону, морфологически) или null. */
function categoryOfWord(word: string): string | null {
  for (const [canon, terms] of CATEGORY_LEXICON) {
    if (terms.some((term) => morphMatch(word, term))) return canon;
  }
  return null;
}

/** Категории, названные в запросе клиента (слова ≥ MIN_STEM, морфо-совпадение с лексиконом). */
function queryCategories(query: string): Set<string> {
  const cats = new Set<string>();
  for (const word of normalize(query).split(' ')) {
    if (word.length < MIN_STEM) continue;
    const canon = categoryOfWord(word);
    if (canon !== null) cats.add(canon);
  }
  return cats;
}

/** Категория товара по ПЕРВОМУ слову названия (в этой базе имя начинается с типа) или null. */
function productCategory(productName: string): string | null {
  const first = firstWord(normalize(productName));
  return first.length === 0 ? null : categoryOfWord(first);
}

/** Убрать разделители (пробелы/дефисы) для сверки токена модели с названием: «BM 27» ≈ «bm27». */
function stripSeparators(text: string): string {
  return text.toLowerCase().replace(/[\s-]+/gu, '');
}

/**
 * Токены модели из текста: латиница+цифра (m2, m3, rs2, bm27, ne-c102, wa-33, wn-118). Сначала
 * склеиваем «буквы<пробел>цифры» → один токен («bm 27» → «bm27»), затем берём латино-цифровые
 * прогоны, где есть И буква, И цифра. Кириллица игнорируется (модели пишутся латиницей); цена
 * («25900») — только цифры — токеном НЕ считается.
 */
export function extractModelTokens(text: string): string[] {
  const merged = text
    .toLowerCase()
    .replace(/([a-z])\s+(?=\d)/gu, '$1')
    .replace(/(\d)\s+(?=[a-z])/gu, '$1');
  const runs = merged.match(/[a-z0-9-]+/gu) ?? [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const run of runs) {
    if (!/[a-z]/u.test(run) || !/\d/u.test(run)) continue;
    const token = run.replace(/-/gu, '');
    if (token.length < 2 || seen.has(token)) continue;
    seen.add(token);
    out.push(token);
  }
  return out;
}

/** Есть ли в тексте запроса хоть один токен конкретной модели. */
export function queryNamesSpecificModel(query: string): boolean {
  return extractModelTokens(query).length > 0;
}

function anyModelTokenInName(tokens: readonly string[], productName: string): boolean {
  const haystack = stripSeparators(productName);
  return tokens.some((token) => haystack.includes(token));
}

/**
 * Совпадает ли найденный товар с запросом по ЛИЧНОСТИ (модель И категория). false = «это другой
 * товар» (др. модель или др. категория) — его цену/наличие нельзя выдавать за запрошенный товар.
 * Консервативно: при отсутствии сигналов (нет токена модели в запросе, категория товара неизвестна)
 * НЕ блокируем — чтобы не глушить легитимные ответы.
 */
export function productIdentityMatches(query: string, productName: string): boolean {
  if (!productName || productName.trim().length === 0) return true;

  // (1) Конфликт модели: в запросе есть токен модели, но его нет в названии товара.
  const models = extractModelTokens(query);
  if (models.length > 0 && !anyModelTokenInName(models, productName)) return false;

  // (2) Конфликт категории: запрос называет категорию, а товар — ДРУГАЯ известная категория.
  const qCats = queryCategories(query);
  if (qCats.size > 0) {
    const pCat = productCategory(productName);
    if (pCat !== null && !qCats.has(pCat)) return false;
  }

  return true;
}

/**
 * Для ambiguous-ветки check_availability: если клиент назвал конкретную модель, а среди кандидатов
 * её нет — «конкретной модели нет» (не отвечать диапазоном по всей категории). Нет токена модели в
 * запросе → ограничение не применяется (true).
 */
export function anyCandidateMatchesModel(query: string, names: readonly string[]): boolean {
  const models = extractModelTokens(query);
  if (models.length === 0) return true;
  return names.some((name) => anyModelTokenInName(models, name));
}
