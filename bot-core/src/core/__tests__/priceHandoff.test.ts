// OWNER: фича «розничная цена» — тесты детектора детерминированной передачи «цены нет» и фраз.

import { describe, expect, it } from 'vitest';
import type { ToolInvocation } from '../../domain/index.js';
import { deflectsToHuman, mentionsManagerToClient } from '../prompt.js';
import { sanitizeClientReply } from '../guardrails.js';
import { buildPricePhrase, formatTenge } from '../pricePhrases.js';
import { detectPriceHandoff, priceHandoffNote, priceHandoffReply } from '../priceHandoff.js';

function invocation(result: unknown, over: Partial<ToolInvocation> = {}): ToolInvocation {
  return { name: 'check_availability', args: { query: 'ингалятор' }, result, ...over };
}

describe('detectPriceHandoff', () => {
  it('вопрос цены + priceMissing с товаром → передача с subject из названия', () => {
    const detected = detectPriceHandoff('сколько стоит ингалятор?', [
      invocation({ disposition: 'in_stock', priceMissing: true, product: { name: 'Ингалятор X' } }),
    ]);
    expect(detected).toEqual({ subject: 'Ингалятор X' });
  });

  it('вопрос наличия (решение владельца «всегда») + priceMissing → передача', () => {
    const detected = detectPriceHandoff('есть ингалятор?', [
      invocation({ disposition: 'ambiguous', priceMissing: true }),
    ]);
    expect(detected).toEqual({ subject: 'ингалятор' }); // subject из args.query
  });

  it('казахский вопрос цены («қанша тұрады») → передача', () => {
    const detected = detectPriceHandoff('ингалятор қанша тұрады?', [
      invocation({ disposition: 'in_stock', priceMissing: true }),
    ]);
    expect(detected).not.toBeNull();
  });

  it('есть инвокация с ценой → null (цену назвала модель), даже при второй с priceMissing', () => {
    expect(
      detectPriceHandoff('сколько стоит?', [
        invocation({ disposition: 'in_stock', retailPrice: 25900 }),
        invocation({ disposition: 'in_stock', priceMissing: true }),
      ]),
    ).toBeNull();
    expect(
      detectPriceHandoff('сколько стоят тонометры?', [
        invocation({ disposition: 'ambiguous', categoryPriceRange: { min: 1, max: 2, count: 3 } }),
      ]),
    ).toBeNull();
  });

  it('интент подбора без цены/наличия → null даже при priceMissing', () => {
    expect(
      detectPriceHandoff('нужен ингалятор для мамы, посоветуйте', [
        invocation({ disposition: 'in_stock', priceMissing: true }),
      ]),
    ).toBeNull();
  });

  it('not_found/без маркера → null; инвокация с error игнорируется', () => {
    expect(
      detectPriceHandoff('сколько стоит?', [invocation({ disposition: 'not_found', found: false })]),
    ).toBeNull();
    expect(
      detectPriceHandoff('сколько стоит?', [
        invocation({ priceMissing: true }, { error: 'сбой инструмента' }),
      ]),
    ).toBeNull();
    expect(detectPriceHandoff('сколько стоит?', [])).toBeNull();
  });
});

describe('priceHandoffReply / priceHandoffNote', () => {
  it('ru/kz: «консультант» (не «менеджер»), без цифр, проходит sanitizeClientReply без изменений', () => {
    for (const language of ['ru', 'kz'] as const) {
      const reply = priceHandoffReply(language);
      expect(reply).toMatch(/консультант/iu);
      expect(mentionsManagerToClient(reply)).toBe(false);
      expect(deflectsToHuman(reply)).toBe(false);
      expect(/\d/.test(reply)).toBe(false);
      expect(sanitizeClientReply(reply, language)).toBe(reply);
    }
  });

  it('note содержит товар и причину для консультанта', () => {
    expect(priceHandoffNote('Ингалятор X')).toMatch(/«Ингалятор X»/);
    expect(priceHandoffNote(null)).toMatch(/товара/);
    expect(priceHandoffNote('  ')).toMatch(/товара/);
  });
});

describe('pricePhrases — форматирование', () => {
  it('formatTenge: пробел-разделитель тысяч, ru/kz', () => {
    expect(formatTenge(25900, 'ru')).toBe('25 900 тенге');
    expect(formatTenge(123000, 'kz')).toBe('123 000 теңге');
    expect(formatTenge(900, 'ru')).toBe('900 тенге');
  });

  it('buildPricePhrase: точная / диапазон / совпавшие тысячи / одна позиция', () => {
    const range = (min: number, max: number, count: number) => ({
      min,
      max,
      minThousands: Math.round(min / 1000),
      maxThousands: Math.round(max / 1000),
      count,
      inStockMatched: count,
      fetchedAt: 0,
      stale: false,
    });
    expect(buildPricePhrase({ retailPrice: 25900 }, 'ru')).toBe('25 900 тенге');
    expect(buildPricePhrase({ range: range(12000, 44000, 29) }, 'ru')).toBe(
      'примерно от 12 до 44 тысяч тенге',
    );
    expect(buildPricePhrase({ range: range(59900, 60400, 4) }, 'ru')).toBe(
      'примерно 60 тысяч тенге',
    );
    expect(buildPricePhrase({ range: range(25900, 25900, 1) }, 'ru')).toBe('25 900 тенге');
    expect(buildPricePhrase({ range: range(12000, 44000, 29) }, 'kz')).toBe(
      'шамамен 12 мың теңгеден 44 мың теңгеге дейін',
    );
  });
});
