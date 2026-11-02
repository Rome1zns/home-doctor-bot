// HOTFIX «Доставка» — юнит-тесты детерминированного правила (без сети/LLM).
// Покрывают чек-лист: общий вопрос, Талдыкорган→Яндекс, другой город→Казпочта, city-follow-up,
// запрет выдуманных городов, защиту от ложного срабатывания на товаре.

import { describe, expect, it } from 'vitest';
import type { ChatTurn } from '../../domain/index.js';
import {
  buildDeliveryReply,
  detectDelivery,
  isDeliveryReply,
  resolveDeliveryReply,
  KB_DELIVERY_DOC,
  type DeliveryScope,
} from '../delivery.js';

const GENERAL_RU = 'Да. По Талдыкоргану — через Яндекс, по другим городам Казахстана — Казпочтой.';
const TALDY_RU = 'По Талдыкоргану — через Яндекс.';
const OTHER_RU = 'В другие города Казахстана — Казпочтой.';

const deliveryHistory: ChatTurn[] = [
  { role: 'user', content: 'Есть доставка?' },
  { role: 'assistant', content: GENERAL_RU },
];

describe('detectDelivery — выбор ветки по сообщению', () => {
  it('«У вас есть доставка?» → general', () => {
    expect(detectDelivery('У вас есть доставка?')).toEqual({ scope: 'general' });
  });

  it('«Как у вас с доставкой?» → general', () => {
    expect(detectDelivery('Как у вас с доставкой?')).toEqual({ scope: 'general' });
  });

  it('«Доставите в Талдыкорган?» → taldykorgan', () => {
    expect(detectDelivery('Доставите в Талдыкорган?')).toEqual({ scope: 'taldykorgan' });
  });

  it('«Доставка в Алматы есть?» → other_city', () => {
    expect(detectDelivery('Доставка в Алматы есть?')).toEqual({ scope: 'other_city' });
  });

  it('city-follow-up «А в Алматы?» (после ответа о доставке) → other_city', () => {
    expect(detectDelivery('А в Алматы?', { prevBotWasDelivery: true })).toEqual({
      scope: 'other_city',
    });
  });

  it('city-follow-up «А в Павлодар?» → other_city', () => {
    expect(detectDelivery('А в Павлодар?', { prevBotWasDelivery: true })).toEqual({
      scope: 'other_city',
    });
  });

  it('«А в Алматы?» БЕЗ контекста доставки → null (обычный путь агента)', () => {
    expect(detectDelivery('А в Алматы?')).toBeNull();
  });

  it('не срабатывает на товар: «Есть тонометр Omron?» → null', () => {
    expect(detectDelivery('Есть тонометр Omron?')).toBeNull();
  });

  it('смешанный «Доставка тонометра есть?» (упомянут товар) → null (ведёт агент)', () => {
    expect(detectDelivery('Доставка тонометра есть?')).toBeNull();
  });

  it('пустое сообщение → null', () => {
    expect(detectDelivery('   ')).toBeNull();
  });
});

describe('buildDeliveryReply — эталонные фразы и запрет выдуманных городов', () => {
  it('RU фразы по веткам', () => {
    expect(buildDeliveryReply('general', 'ru')).toBe(GENERAL_RU);
    expect(buildDeliveryReply('taldykorgan', 'ru')).toBe(TALDY_RU);
    expect(buildDeliveryReply('other_city', 'ru')).toBe(OTHER_RU);
  });

  it('KZ фразы по веткам (Қазпошта/Яндекс)', () => {
    expect(buildDeliveryReply('general', 'kz')).toContain('Қазпошта');
    expect(buildDeliveryReply('general', 'kz')).toContain('Яндекс');
    expect(buildDeliveryReply('taldykorgan', 'kz')).toContain('Яндекс');
    expect(buildDeliveryReply('other_city', 'kz')).toContain('Қазпошта');
  });

  it('unknown язык → RU по умолчанию', () => {
    expect(buildDeliveryReply('general', 'unknown')).toBe(GENERAL_RU);
  });

  it('НИ В ОДНОЙ ветке/языке нет чужих городов (только Талдыкорган), нет «менеджер»/markdown', () => {
    const scopes: DeliveryScope[] = ['general', 'taldykorgan', 'other_city'];
    for (const scope of scopes) {
      for (const lang of ['ru', 'kz', 'unknown'] as const) {
        const reply = buildDeliveryReply(scope, lang);
        expect(reply).not.toMatch(/павлодар|алмат|астан|шымкент|караганд|актобе|атырау/i);
        expect(reply).not.toMatch(/менеджер/i);
        expect(reply).not.toMatch(/[#*`]|References|Источники/i);
      }
    }
  });
});

describe('resolveDeliveryReply — единая точка для agent.run', () => {
  it('общий вопрос без истории → general RU', () => {
    expect(
      resolveDeliveryReply({ userMessage: 'У вас есть доставка?', history: [], language: 'ru' }),
    ).toBe(GENERAL_RU);
  });

  it('follow-up «а в павлодар?» после ответа о доставке → Казпочта, без слова «Павлодар»', () => {
    const reply = resolveDeliveryReply({
      userMessage: 'а в павлодар?',
      history: deliveryHistory,
      language: 'ru',
    });
    expect(reply).toBe(OTHER_RU);
    expect(reply).not.toMatch(/павлодар/i);
  });

  it('follow-up «а в талдыкорган?» → Яндекс', () => {
    expect(
      resolveDeliveryReply({
        userMessage: 'а в талдыкорган?',
        history: deliveryHistory,
        language: 'ru',
      }),
    ).toBe(TALDY_RU);
  });

  it('city без контекста доставки → null (не перехватываем)', () => {
    expect(
      resolveDeliveryReply({ userMessage: 'а в Алматы?', history: [], language: 'ru' }),
    ).toBeNull();
  });

  it('не-доставка → null', () => {
    expect(
      resolveDeliveryReply({ userMessage: 'Сколько стоит тонометр?', history: [], language: 'ru' }),
    ).toBeNull();
  });
});

describe('isDeliveryReply / KB_DELIVERY_DOC', () => {
  it('распознаёт ответ о доставке по маркеру', () => {
    expect(isDeliveryReply(GENERAL_RU)).toBe(true);
    expect(isDeliveryReply(OTHER_RU)).toBe(true);
    expect(isDeliveryReply('Здравствуйте! Чем помочь?')).toBe(false);
  });

  it('KB-документ синхронен с правилом (Талдыкорган→Яндекс, остальное→Казпочта)', () => {
    expect(KB_DELIVERY_DOC).toMatch(/Талдыкорган/);
    expect(KB_DELIVERY_DOC).toMatch(/Яндекс/);
    expect(KB_DELIVERY_DOC).toMatch(/Казпочт/);
  });
});
