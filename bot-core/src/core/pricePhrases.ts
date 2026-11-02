// OWNER: фича «розничная цена» (2026-07-02) — форматирование ценовых фраз для клиента (ru/kz).
//
// Слой данных (services/inventory/priceSnapshot.ts) отдаёт ЧИСЛА (сырые тенге + округление до
// тысяч), здесь из них собирается готовая фраза pricePhrase для подсказки модели. Правила ТЗ:
// конкретная позиция → точная розничная цена; категория → «примерно от X до Y тысяч тенге»
// (округление до тысяч); одна позиция в категории → одиночная фраза. Без скидок и акций.
// Стоп-слов (база/1С/инструменты) во фразах нет — FORBIDDEN_META_RE их не заденет.

import type { Language } from '../domain/index.js';
import type { CategoryPriceRange } from '../services/inventory/priceSnapshot.js';

/** «25 900 тенге» / «25 900 теңге» — точная цена с пробелом-разделителем тысяч. */
export function formatTenge(price: number, language: Language): string {
  const digits = Math.round(price)
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
  return language === 'kz' ? `${digits} теңге` : `${digits} тенге`;
}

/** Вход buildPricePhrase: либо точная цена позиции, либо диапазон по категории. */
export type PricePhraseInput = { retailPrice: number } | { range: CategoryPriceRange };

/**
 * Готовая фраза цены для клиента (модель обязана использовать её дословно — промпт §6):
 * - точная цена позиции → «25 900 тенге»;
 * - диапазон из одной позиции (count===1 или min===max) → точная цена;
 * - тысячи совпали → «примерно 26 тысяч тенге» / «шамамен 26 мың теңге»;
 * - иначе → «примерно от 12 до 44 тысяч тенге» / «шамамен 12 мың теңгеден 44 мың теңгеге дейін».
 */
export function buildPricePhrase(input: PricePhraseInput, language: Language): string {
  if ('retailPrice' in input) return formatTenge(input.retailPrice, language);

  const { range } = input;
  if (range.count === 1 || range.min === range.max) return formatTenge(range.min, language);
  if (range.minThousands === range.maxThousands) {
    return language === 'kz'
      ? `шамамен ${range.minThousands} мың теңге`
      : `примерно ${range.minThousands} тысяч тенге`;
  }
  return language === 'kz'
    ? `шамамен ${range.minThousands} мың теңгеден ${range.maxThousands} мың теңгеге дейін`
    : `примерно от ${range.minThousands} до ${range.maxThousands} тысяч тенге`;
}
