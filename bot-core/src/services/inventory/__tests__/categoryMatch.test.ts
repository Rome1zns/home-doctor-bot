// OWNER: фича «розничная цена» — тесты категорийного матчера (первое слово + морфология + синонимы).

import { describe, expect, it } from 'vitest';
import { firstWord, matchesCategory, morphMatch, normalizeName } from '../categoryMatch.js';

const norm = (name: string): string => normalizeName(name);

describe('normalizeName / firstWord', () => {
  it('lower, кавычки убраны, пробелы схлопнуты', () => {
    expect(normalizeName('  Тонометр  «ONYX»  "Vega"  ')).toBe('тонометр onyx vega');
  });

  it('первое слово: дефис не разделитель («кресло-коляска» цельное)', () => {
    expect(firstWord('кресло-коляска инвалидная')).toBe('кресло-коляска');
    expect(firstWord('тонометр ld-12 автомат')).toBe('тонометр');
  });
});

describe('morphMatch (русская морфология по общему префиксу)', () => {
  it('падежи и число: тонометр/тонометры/тонометра', () => {
    expect(morphMatch('тонометры', 'тонометр')).toBe(true);
    expect(morphMatch('тонометра', 'тонометр')).toBe(true);
  });

  it('короткие/ложные совпадения отсечены', () => {
    expect(morphMatch('кос', 'костыль')).toBe(false);
    expect(morphMatch('коса', 'костыль')).toBe(false);
  });
});

describe('matchesCategory', () => {
  it('прямое совпадение и морфология запроса', () => {
    expect(matchesCategory(norm('Тонометр Omron автомат на плечо М1'), 'тонометр')).toBe(true);
    expect(matchesCategory(norm('Тонометр LD-12 автомат'), 'тонометры')).toBe(true);
    expect(matchesCategory(norm('Корсет брюшной 240 XL'), 'корсета')).toBe(true);
  });

  it('синонимы в обе стороны: ингалятор ↔ небулайзер (в т.ч. во множественном числе)', () => {
    expect(matchesCategory(norm('Небулайзер компрессорный CN-233'), 'ингалятор')).toBe(true);
    expect(matchesCategory(norm('Ингалятор B.Well WN-118'), 'небулайзер')).toBe(true);
    expect(matchesCategory(norm('Небулайзер компрессорный CN-233'), 'ингаляторы')).toBe(true);
  });

  it('аксессуары НЕ попадают в категорию (правило первого слова)', () => {
    expect(matchesCategory(norm('Фильтр воздушный 5 шт для небулайзера OMRON'), 'небулайзер')).toBe(
      false,
    );
    expect(matchesCategory(norm('Наконечник д/костылей и тростей №19'), 'костыли')).toBe(false);
    expect(matchesCategory(norm('Тест-полоски для глюкометра Y330'), 'глюкометр')).toBe(false);
  });

  it('кресло-коляска матчится и по «коляска», и по «кресло-коляска»', () => {
    expect(matchesCategory(norm('КОЛЯСКА ИНВ., СКЛАД., СЪЕМ. ПОДЛОКОТ.'), 'коляска')).toBe(true);
    expect(matchesCategory(norm('Кресло-коляска инвалидная FS809'), 'коляска')).toBe(true);
    expect(matchesCategory(norm('Кресло-коляска инвалидная FS809'), 'кресло-коляска')).toBe(true);
  });

  it('многословный запрос: категория не первым словом («инвалидные коляски» → «коляска»)', () => {
    expect(matchesCategory(norm('Коляска для инвалидов FS802-35'), 'инвалидные коляски')).toBe(true);
    expect(matchesCategory(norm('Инвалидные коляски Life Cor FS 869L'), 'инвалидные коляски')).toBe(
      true,
    );
    expect(matchesCategory(norm('Кресло-коляска инвалидная FS809'), 'инвалидные коляски')).toBe(true);
  });

  it('нормализация кавычек в названии', () => {
    expect(matchesCategory(norm('«Тонометр» LD2 полуавтомат'), 'тонометр')).toBe(true);
  });

  it('короткий или пустой запрос → false', () => {
    expect(matchesCategory(norm('Тонометр LD2'), 'ток')).toBe(false);
    expect(matchesCategory(norm('Тонометр LD2'), '')).toBe(false);
  });
});

describe('morphMatch — ужесточённый префикс (баг 2026-07-02: «корсет»↔«корсаж»)', () => {
  it('разные слова одинаковой длины с общим 4-буквенным префиксом больше не совпадают', () => {
    expect(morphMatch('корсет', 'корсаж')).toBe(false);
    expect(matchesCategory(norm('Корсаж вечерний женский'), 'корсет')).toBe(false);
  });

  it('склонения по-прежнему совпадают (регресс)', () => {
    expect(morphMatch('костыль', 'костыли')).toBe(true);
    expect(morphMatch('тонометры', 'тонометр')).toBe(true);
  });
});

describe('matchesCategory — категория «Подарки и аксессуары для врачей»', () => {
  it('прямые совпадения подарочных терминов по первому слову названия', () => {
    expect(matchesCategory(norm('Брелок металлический для ключей'), 'брелок')).toBe(true);
    expect(matchesCategory(norm('Блокнот кожаный А5'), 'блокноты')).toBe(true);
    expect(matchesCategory(norm('Футболка тематическая XL'), 'футболка')).toBe(true);
    expect(matchesCategory(norm('Браслет серебряный'), 'браслет')).toBe(true);
  });

  it('синоним кружка ↔ термокружка в обе стороны', () => {
    expect(matchesCategory(norm('Термокружка металлическая 350 мл'), 'кружка')).toBe(true);
    expect(matchesCategory(norm('Кружка керамическая'), 'термокружка')).toBe(true);
    expect(matchesCategory(norm('Термокружка металлическая 350 мл'), 'термокружки')).toBe(true);
  });

  it('подарочный термин НЕ затягивает медизделие (правило первого слова)', () => {
    expect(matchesCategory(norm('Тонометр Omron M2 автомат'), 'брелок')).toBe(false);
    expect(matchesCategory(norm('Ингалятор компрессорный'), 'блокнот')).toBe(false);
  });
});
