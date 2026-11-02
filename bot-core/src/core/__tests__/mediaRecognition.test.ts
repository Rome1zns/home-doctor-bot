import { describe, expect, it } from 'vitest';
import { parseMediaJson } from '../vision.js';
import { createLogger } from '../../config/logger.js';

describe('parseMediaJson', () => {
  const logger = createLogger({ sink: () => {} });

  it('распознает категорию product и список товаров', () => {
    const raw = JSON.stringify({
      category: 'product',
      summary: 'Калоприемник Coloplast Alterna 17500, однокомпонентный',
      detected_items: ['Coloplast Alterna 17500', 'медицинский пластырь'],
    });

    const result = parseMediaJson(raw, logger);
    expect(result.category).toBe('product');
    expect(result.summary).toContain('Coloplast');
    expect(result.detectedItems).toEqual(['Coloplast Alterna 17500', 'медицинский пластырь']);
    expect(result.riskReason).toBeUndefined();
  });

  it('распознает категорию prescription (рецепт врача)', () => {
    const raw = JSON.stringify({
      category: 'prescription',
      summary: 'Рецепт врача со списком: Ингалятор Omron, физраствор 0.9%',
      detected_items: ['Ингалятор Omron', 'физраствор 0.9%'],
    });

    const result = parseMediaJson(raw, logger);
    expect(result.category).toBe('prescription');
    expect(result.detectedItems.length).toBe(2);
  });

  it('распознает категорию medical_risk и причину', () => {
    const raw = JSON.stringify({
      category: 'medical_risk',
      summary: 'Фото открытой раны на ноге с отеком',
      detected_items: [],
      risk_reason: 'открытая инфицированная рана',
    });

    const result = parseMediaJson(raw, logger);
    expect(result.category).toBe('medical_risk');
    expect(result.riskReason).toBe('открытая инфицированная рана');
  });

  it('распознает категорию receipt (чек об оплате)', () => {
    const raw = JSON.stringify({
      category: 'receipt',
      summary: 'Квитанция Kaspi Gold на сумму 14 500 ₸',
      detected_items: ['Квитанция Kaspi Gold'],
    });

    const result = parseMediaJson(raw, logger);
    expect(result.category).toBe('receipt');
    expect(result.summary).toContain('Kaspi Gold');
  });

  it('распознает немедицинский товар (бытовая техника, электроника, одежда) в категории product', () => {
    const raw = JSON.stringify({
      category: 'product',
      summary: 'Электрический чайник Philips HD9305, металлический корпус',
      detected_items: ['Электрический чайник Philips HD9305'],
    });

    const result = parseMediaJson(raw, logger);
    expect(result.category).toBe('product');
    expect(result.summary).toContain('Philips');
    expect(result.detectedItems).toEqual(['Электрический чайник Philips HD9305']);
  });

  it('устойчив к невалидному или обрезанному JSON', () => {
    const raw = 'какой-то текст без json {невалидный json';
    const result = parseMediaJson(raw, logger);
    expect(result.category).toBe('other');
  });
});

describe('mediaHandoff and receipt notes', () => {
  it('корректно формирует заметку консультанту с деталями риска', async () => {
    const { mediaHandoffNote, mediaHandoffReply } = await import('../handoff.js');
    const note = mediaHandoffNote('medical_risk', 'глубокая рана на ноге');
    expect(note).toContain('глубокая рана на ноге');
    expect(note).toContain('Медицинский риск');

    const receiptNote = mediaHandoffNote('receipt', 'Kaspi чек 15 000 тг');
    expect(receiptNote).toContain('чек/квитанцию');
    expect(receiptNote).toContain('Kaspi чек 15 000 тг');

    const replyRu = mediaHandoffReply('receipt', 'ru');
    expect(replyRu).toContain('квитанцию');

    const replyKz = mediaHandoffReply('receipt', 'kz');
    expect(replyKz).toContain('түбіртегін');
  });
});
