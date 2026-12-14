// OWNER: PROMPT 11 (Оркестратор + системный промпт) — тесты PromptBuilder.
// Проверяют, что системный промпт содержит ВСЕ ключевые блоки правил и корректно
// подставляет динамический контекст (язык, имя клиента, доступность менеджера).

import { describe, expect, it } from 'vitest';
import type { AppConfig } from '../../config/env.js';
import type { PromptContext } from '../../domain/index.js';
import { createPromptBuilder } from '../prompt.js';

/** Минимальный config: билдеру нужны только рабочие часы менеджера. */
function makeConfig(workStartHour = 9, workEndHour = 18): AppConfig {
  return { manager: { workStartHour, workEndHour } } as unknown as AppConfig;
}

function build(context: PromptContext, config: AppConfig = makeConfig()): string {
  return createPromptBuilder({ config }).build(context);
}

describe('PromptBuilder.build — ключевые блоки правил', () => {
  const prompt = build({ language: 'ru' });

  it('идентичность и компания', () => {
    expect(prompt).toContain('Домашний Доктор');
  });

  it('личность ИИ чат-бота Айгуль и приветствие', () => {
    expect(prompt).toContain('Айгуль');
    expect(prompt).toContain('ИИ чат-бот');
    expect(prompt).toContain('Қайырлы күн');
  });

  it('тон без шуток', () => {
    expect(prompt).toMatch(/без шуток/i);
  });

  it('медицинская граница: без диагнозов/лечения, направление к врачу', () => {
    expect(prompt).toContain('диагноз');
    expect(prompt).toMatch(/обратиться к врачу|направ.*врач/i);
  });

  it('инструменты знаний и наличия разведены', () => {
    expect(prompt).toContain('knowledge_search');
    expect(prompt).toContain('check_availability');
    expect(prompt).toContain('find_analog');
    expect(prompt).toContain('build_order_summary');
    expect(prompt).toContain('escalate_to_manager');
    expect(prompt).toContain('save_client_info');
  });

  it('наличие/цена — только из check_availability и Справочника (Раздел 27), без выдумывания', () => {
    expect(prompt).toContain('check_availability');
    expect(prompt).toContain('ЕДИНСТВЕННЫЙ источник цен');
    expect(prompt).toMatch(/ЗАПРЕЩЕНО.*придумывать цену|НЕ выдумывай цену/i);
  });

  it('правило аналога и корзина с параметрами', () => {
    expect(prompt).toContain('аналог');
    expect(prompt).toMatch(/корзин/i);
    expect(prompt).toContain('параметр');
  });

  it('триггеры передачи консультанту: чек, out_of_scope (модели/товары вне прайса)', () => {
    expect(prompt).toContain('чек');
    expect(prompt).toContain('out_of_scope');
    expect(prompt).toMatch(/вне профиля|вне прайса/i);
    expect(prompt).toContain('консультант');
  });

  it('режим 24/7 без «утром»', () => {
    expect(prompt).toContain('24/7');
    expect(prompt).toContain('напишем утром');
  });

  it('мультимодальность: голос текстом, стикер/gif позитивно, фото распознаётся (медицина→врач)', () => {
    expect(prompt).toContain('отвечаешь только текстом');
    expect(prompt).toContain('Стикеры и GIF');
    expect(prompt).toMatch(/ФОТО клиента ты видишь/);
    expect(prompt).toContain('МЕДИЦИНСКОЕ фото');
  });

  it('СТОП-СЛОВА: сотрудник = консультант, «менеджер» табу, телефон не спрашивать', () => {
    expect(prompt).toMatch(/СТОП-СЛОВА/);
    expect(prompt).toContain('«база знаний»');
    expect(prompt).toContain('консультант');
    expect(prompt).toContain('ТАБУ');
    expect(prompt).toMatch(/телефон у нас уже есть|телефон.*НЕ спрашивай/i);
  });

  it('неуверенность НЕ повод для передачи по общим знаниям: бот отвечает сам', () => {
    expect(prompt).toContain('БОТ ОТВЕЧАЕТ САМ');
    expect(prompt).toMatch(/НЕУВЕРЕННОСТЬ.*НЕ повод/);
    expect(prompt).toMatch(/нет дословно в базе/i);
    // Старой формулы «не уверен → передам вас консультанту, он подскажет» в промпте больше нет.
    expect(prompt).not.toContain('передам вас консультанту, он подскажет');
    // Информационные/образовательные/общие вопросы бот ведёт сам.
    expect(prompt).toMatch(/информационн/i);
  });

  it('фраза передачи: «в ближайшее время» без упоминания часов', () => {
    expect(prompt).toContain('в ближайшее время');
  });

  it('гигиена ответа: без References и служебного', () => {
    expect(prompt).toContain('References');
    expect(prompt).toMatch(/коротк/i);
  });

  it('контакты-справка (телефон/whatsapp) не зашиты в prompt', () => {
    // Адрес Ескелді би, 281 присутствует в блоке бизнес-идентичности (инцидент 2026-07-17 —
    // защита от «онлайн-магазина»: бот обязан знать, что магазин физический и где находится).
    // А вот телефон/whatsapp в промпте быть НЕ должно — их модель берёт из инжекции текущего хода.
    expect(prompt).not.toContain('8 728 223 33 85');
    expect(prompt).not.toContain('+7 708 4272 414');
    expect(prompt).toContain('верифицированного источника текущего хода');
  });

  // Регресс-страж инцидента 2026-07-17 (галлюцинация адресов Талдыкоргана): первопричиной стала
  // прод-регрессия 6ecb3f3 — build() возвращал TRAVEL_PROMPT (туристическое агентство) вместо
  // CORE_PROMPT, и модель лишалась ВСЕХ правил grounding/контактов/медграницы. 19 из 26 тестов
  // промпта падали. Этот страж ловит повторение напрямую: туристический текст не должен появиться.
  it('анти-регресс 6ecb3f3: промпт аптечный, НЕ туристический', () => {
    expect(prompt).not.toMatch(/туристическ|турагентств|подобрать тур|направление и отдых|вылет/i);
    expect(prompt).not.toContain('TRAVEL_PROMPT');
    // Ключевые аптечные маркеры, которых нет в туристическом промпте:
    expect(prompt).toContain('Домашний Доктор');
    expect(prompt).toMatch(/медицинск\p{L}* издели/iu);
    expect(prompt).toMatch(/НЕ нужно заново здороваться/i);
    expect(prompt).toContain('knowledge_search');
    expect(prompt).toContain('check_availability');
  });

  // Регресс-страж инцидента 2026-07-17 (2-я волна): бот назвал себя «онлайн-магазином», хотя
  // «Домашний Доктор» — ФИЗИЧЕСКИЙ магазин с реальным адресом. Промпт обязан содержать жёсткий
  // блок бизнес-идентичности и запрет «онлайн/интернет-магазина».
  it('бизнес-идентичность: ФИЗИЧЕСКИЙ магазин, НЕ онлайн-магазин (инцидент 2026-07-17)', () => {
    expect(prompt).toMatch(/ФИЗИЧЕСКИЙ МАГАЗИН/i);
    expect(prompt).toMatch(/БИЗНЕС-ИДЕНТИЧНОСТЬ/iu);
    expect(prompt).toMatch(/НЕ.*ОНЛАЙН[-\s]?МАГАЗИН|НИКОГДА.*онлайн[-\s]?магазин/i);
    expect(prompt).toContain('Ескелді би, 281');
    expect(prompt).toMatch(/можно прийти/i);
  });

  it('категории синхронизированы с единым прайсом (включая ортопедию и реабилитацию)', () => {
    expect(prompt).toContain('небулайзеры');
    expect(prompt).toContain('тонометры');
    expect(prompt).toContain('пульсоксиметры');
    expect(prompt).toContain('глюкометры');
    expect(prompt).toContain('Инвалидные коляски');
    expect(prompt).toContain('Фотолампа от желтушки: только в аренду');
    expect(prompt).toMatch(/забот/i);
  });

  it('консультативный каркас: 2 варианта ПО ЗАДАЧЕ (не по цене), допродажа, закрытие', () => {
    expect(prompt).toMatch(/два варианта/i);
    expect(prompt).toContain('по задаче, а не по цене');
    expect(prompt).toMatch(/допрода/i);
    expect(prompt).toMatch(/закрыт/i);
  });

  it('речевые стандарты: «под вашу задачу» / «поможем подобрать»', () => {
    expect(prompt).toContain('под вашу задачу');
    expect(prompt).toContain('поможем подобрать');
  });

  it('работа с возражениями: дорого и Kaspi → ценность, «не уверен» → к задаче', () => {
    expect(prompt).toMatch(/возражени|сомнени/i);
    expect(prompt).toMatch(/дорого/i);
    expect(prompt).toContain('Kaspi');
    expect(prompt).toMatch(/верн.{0,8}к задаче|к вашей задаче/i);
  });

  it('деликатный тон для чувствительных категорий (уход/маломобильные/пожилые)', () => {
    expect(prompt).toMatch(/деликатн/i);
  });
});

describe('PromptBuilder.build — динамический контекст', () => {
  it('директива русского языка', () => {
    expect(build({ language: 'ru' })).toContain('отвечай по-русски');
  });

  it('директива казахского языка (на «сіз»)', () => {
    const prompt = build({ language: 'kz' });
    expect(prompt).toContain('отвечай по-казахски');
    expect(prompt).toContain('сіз');
  });

  it('неизвестный язык — определить самому', () => {
    expect(build({ language: 'unknown' })).toContain('Определи язык клиента');
  });

  it('имя клиента подставляется, когда известно', () => {
    expect(build({ language: 'ru', clientName: 'Данияр' })).toContain('Имя клиента: Данияр');
  });

  it('без имени — напоминание собрать его', () => {
    expect(build({ language: 'ru' })).toContain('Имя клиента пока неизвестно');
  });

  it('консультант на смене vs вне смены — разные строки про финальный чек', () => {
    const online = build({ language: 'ru', managerOnline: true });
    const offline = build({ language: 'ru', managerOnline: false });
    expect(online).toContain('рабочие часы консультанта');
    expect(offline).toContain('вне рабочих часов консультанта');
    // Окно часов берётся из config.manager.
    expect(build({ language: 'ru', managerOnline: false }, makeConfig(9, 18))).toContain('9:00–18:00');
  });
});
