// HOTFIX «Контакты/Адрес/Филиалы» — юнит-тесты детерминированного ответа (без сети/LLM).
// Зеркало delivery.test.ts. Инцидент 2026-07-17: на «какой адрес / какие филиалы / где вы
// находитесь» бот выдумал «Шевченко 114» и «Биржан Сала 395» и отверг реальный «Ескелді би, 281».
// Здесь фиксируем, что чистый контактный/адресный/филиальный вопрос всегда даёт канонический ответ
// из конфига, а mixed-вопросы (контакты + товар/цена) уходят агенту (null).

import { describe, expect, it } from 'vitest';
import { buildContactsReply, resolveContactsReply } from '../contacts.js';

const DEFAULT_ADDRESS_RU =
  'Адрес: ул. Ескелді би, 281. ежедневно с 9:00 до 19:00. Телефон: 8 728 223 33 85. WhatsApp: +7 708 4272 414.';

describe('resolveContactsReply — детерминированный ответ по контактам (минуя LLM)', () => {
  it('«Какой у вас адрес?» → канонический ответ RU', () => {
    expect(resolveContactsReply({ userMessage: 'Какой у вас адрес?', history: [], language: 'ru' }))
      .toBe(DEFAULT_ADDRESS_RU);
  });

  it('«Где вы находитесь?» → канонический ответ', () => {
    expect(resolveContactsReply({ userMessage: 'Где вы находитесь?', history: [], language: 'ru' }))
      .toBe(DEFAULT_ADDRESS_RU);
  });

  it('«Какие у вас филиалы в Талдыкоргане?» → канонический ответ (один адрес)', () => {
    expect(
      resolveContactsReply({
        userMessage: 'Какие у вас филиалы в Талдыкоргане?',
        history: [],
        language: 'ru',
      }),
    ).toBe(DEFAULT_ADDRESS_RU);
  });

  it('«У вас есть филиал на Ескелди би?» → канонический ответ (подтверждаем реальный)', () => {
    expect(
      resolveContactsReply({
        userMessage: 'У вас есть филиал на Ескелди би?',
        history: [],
        language: 'ru',
      }),
    ).toBe(DEFAULT_ADDRESS_RU);
  });

  it('«Телефон/график/WhatsApp» → канонический ответ', () => {
    expect(
      resolveContactsReply({ userMessage: 'Какой у вас телефон и график?', history: [], language: 'ru' }),
    ).toBe(DEFAULT_ADDRESS_RU);
  });

  it('kk «Мекенжайыңыз қандай?» → канонический ответ на казахском', () => {
    const reply = resolveContactsReply({
      userMessage: 'Мекенжайыңыз қандай?',
      history: [],
      language: 'kz',
    });
    expect(reply).toContain('Мекенжайымыз:');
    expect(reply).toContain('Ескелді би, 281');
  });

  // Инцидент 2026-07-17: на «где вы находитесь» бот ответил «мы онлайн-магазин», а не дал адрес.
  // Детерминированный ответ обязан содержать ФАКТИЧЕСКИЙ адрес и НЕ содержать «онлайн-магазин».
  it('«Где вы находитесь?» → реальный адрес, НЕ «онлайн-магазин» (инцидент 2026-07-17)', () => {
    const reply = resolveContactsReply({
      userMessage: 'Где вы находитесь?',
      history: [],
      language: 'ru',
    });
    expect(reply).not.toBeNull();
    expect(reply).toContain('Ескелді би, 281');
    expect(reply).not.toMatch(/онлайн[-\s]?магазин|интернет[-\s]?магазин/i);
  });
});

describe('resolveContactsReply — НЕ перехватывает (отдаёт агенту)', () => {
  it('mixed «адрес + товар»: «Какой адрес и есть ли ингалятор?» → null', () => {
    expect(
      resolveContactsReply({
        userMessage: 'Какой у вас адрес и есть ли ингалятор?',
        history: [],
        language: 'ru',
      }),
    ).toBeNull();
  });

  it('mixed «где вы + цена тонометра»: → null', () => {
    expect(
      resolveContactsReply({
        userMessage: 'Где вы находитесь и сколько стоит тонометр?',
        history: [],
        language: 'ru',
      }),
    ).toBeNull();
  });

  it('голый вопрос о товаре без контактов: «Есть ингалятор?» → null', () => {
    expect(
      resolveContactsReply({ userMessage: 'Есть ингалятор?', history: [], language: 'ru' }),
    ).toBeNull();
  });

  it('приветствие: «Здравствуйте» → null', () => {
    expect(
      resolveContactsReply({ userMessage: 'Здравствуйте', history: [], language: 'ru' }),
    ).toBeNull();
  });

  it('«В чём ваше преимущество от других аптек?» → null (не перехватывает, отдаёт агенту)', () => {
    expect(
      resolveContactsReply({
        userMessage: 'В чём ваше преимущество от других аптек?',
        history: [],
        language: 'ru',
      }),
    ).toBeNull();
  });

  it('«Чем вы отличаетесь от других аптек?» → null (отдаёт агенту)', () => {
    expect(
      resolveContactsReply({
        userMessage: 'Чем вы отличаетесь от других аптек?',
        history: [],
        language: 'ru',
      }),
    ).toBeNull();
  });
});

describe('buildContactsReply — источник правды и язык', () => {
  it('RU содержит все поля из конфига', () => {
    const reply = buildContactsReply('ru');
    expect(reply).toContain('Ескелді би, 281');
    expect(reply).toContain('9:00');
    expect(reply).toContain('8 728 223 33 85');
    expect(reply).toContain('+7 708 4272 414');
  });

  it('KZ содержит канонический адрес и казахский префикс', () => {
    const reply = buildContactsReply('kz');
    expect(reply).toContain('Мекенжайымыз:');
    expect(reply).toContain('Ескелді би, 281');
  });

  it('уважает кастомный конфиг (не только дефолт)', () => {
    const reply = buildContactsReply('ru', {
      business: { address: 'ул. Тестовая, 1', hours: 'пн–пт', phone: '000', whatsapp: '+0' },
    });
    expect(reply).toContain('Тестовая, 1');
    expect(reply).not.toContain('Ескелді');
  });
});
