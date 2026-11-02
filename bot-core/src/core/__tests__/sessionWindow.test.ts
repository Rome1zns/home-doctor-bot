// Тесты окна текущей сессии (core/sessionWindow.ts) + регресс инцидента 2026-07-07:
// на возврате после >24ч паузы прошлая (брошенная) ветка подбора НЕ попадает в историю модели,
// и потому continuesProductSelection перестаёт форсить knowledge_search на простом «Здравствуйте».

import { describe, expect, it } from 'vitest';
import type { ChatTurn, Message } from '../../domain/index.js';
import { currentSessionMessages, SESSION_GAP_MS } from '../sessionWindow.js';
import { continuesProductSelection, classifyIntent, isGreetingOnly } from '../guardrails.js';

const DAY = 24 * 60 * 60 * 1000;
const T0 = Date.parse('2026-07-07T04:25:00.000Z');

function msg(sender: Message['sender'], text: string, createdAt: string): Message {
  return {
    id: `${sender}-${createdAt}`,
    conversationId: 'c1',
    sender,
    kind: 'text',
    text,
    transcript: null,
    mediaRef: null,
    createdAt,
  };
}

function turns(messages: Message[]): ChatTurn[] {
  return messages.map((m) => ({ role: m.sender === 'client' ? 'user' : 'assistant', content: m.text ?? '' }));
}

describe('currentSessionMessages', () => {
  it('пустой вход → пустой выход', () => {
    expect(currentSessionMessages([], T0)).toEqual([]);
  });

  it('активная сессия (все интервалы < порога) → всё сохраняется', () => {
    const ms = [
      msg('client', 'есть тонометр?', '2026-07-07T04:20:00.000Z'),
      msg('bot', 'Да. Для кого?', '2026-07-07T04:20:10.000Z'),
      msg('client', 'для мамы', '2026-07-07T04:21:00.000Z'),
    ];
    expect(currentSessionMessages(ms, T0)).toHaveLength(3);
  });

  it('прошлая сессия до разрыва ≥ порога отбрасывается, текущая остаётся', () => {
    const ms = [
      msg('client', 'Есть глюкометры?', '2026-07-02T07:02:00.000Z'),
      msg('bot', 'Да. Какой глюкометр?', '2026-07-02T07:03:00.000Z'), // 5 дней назад
      msg('bot', 'Здравствуйте, меня зовут Айгуль. Чем могу помочь?', '2026-07-07T04:24:57.000Z'),
    ];
    const kept = currentSessionMessages(ms, T0);
    expect(kept).toHaveLength(1);
    expect(kept[0]?.text).toContain('Айгуль');
  });

  it('даже новейшее сообщение старше порога → истории нет (текущий ход открывает новую сессию)', () => {
    const ms = [
      msg('client', 'Есть глюкометры?', '2026-07-02T07:02:00.000Z'),
      msg('bot', 'Да. Какой глюкометр?', '2026-07-02T07:03:00.000Z'),
    ];
    expect(currentSessionMessages(ms, T0)).toEqual([]); // всё старше суток относительно now
  });

  it('сообщение бота/консультанта в паузе клиента НЕ «мостит» разрыв (граница = молчание КЛИЕНТА)', () => {
    // Клиент молчал > суток (Day0 14:10 → Day1 15:30), но в паузе консультант ответил в чате.
    // Разрыв должен считаться по клиенту (как shouldGreet), а не по соседним сообщениям.
    const ms = [
      msg('client', 'Нужны тестполоски на глюкометр', '2026-07-06T14:10:00.000Z'),
      msg('bot', 'Да. У вас какой глюкометр?', '2026-07-06T14:11:00.000Z'),
      msg('manager', 'Здравствуйте, это консультант, подскажу по глюкометру.', '2026-07-07T04:00:00.000Z'),
    ];
    const kept = currentSessionMessages(ms, Date.parse('2026-07-07T15:30:00.000Z'));
    // Брошенная ветка глюкометра (client+bot Day0) отсечена; остаётся только сообщение в текущей сессии.
    expect(kept.map((m) => m.sender)).toEqual(['manager']);
    expect(kept.some((m) => /глюкометр/i.test(m.text ?? ''))).toBe(true); // (то, что осталось — уже не «вопрос бота»)
    expect(continuesProductSelection(turns(kept))).toBe(false); // ветка «какой глюкометр?» ушла
  });

  it('битая метка времени → консервативный обрыв на новой сессии', () => {
    const ms = [
      msg('client', 'старое', 'не-дата'),
      msg('bot', 'свежее', '2026-07-07T04:24:50.000Z'),
    ];
    const kept = currentSessionMessages(ms, T0);
    expect(kept).toHaveLength(1);
    expect(kept[0]?.text).toBe('свежее');
  });

  it('порог = GREETING_GAP_MS (сутки)', () => {
    expect(SESSION_GAP_MS).toBe(DAY);
  });
});

describe('регресс инцидента 2026-07-07 (conv 5f78f80b): фильтр гасит воскрешение брошенной темы', () => {
  // Точная реконструкция «свежих» сообщений, которые модель видела на «Здравствуйте» 07-07.
  const history = [
    msg('client', 'Есть глюкометры?', '2026-07-02T07:02:00.000Z'),
    msg('bot', 'Да, есть. Есть модели Armedon и Vivachek. Для кого нужен глюкометр?', '2026-07-02T07:02:36.000Z'),
    msg('client', 'Нужны тестполоски на глюкометр', '2026-07-02T07:03:11.000Z'),
    msg('bot', 'Да. Тест-полоски подбирают под глюкометр. У вас какой глюкометр?', '2026-07-02T07:03:31.000Z'),
    msg('bot', 'Здравствуйте, меня зовут Айгуль, я ИИ чат-бот. Чем могу помочь?', '2026-07-07T04:24:57.000Z'),
  ];

  it('ДО фикса: continuesProductSelection=true (re-greeting «?» + «глюкометр» в окне) → форс knowledge_search', () => {
    expect(continuesProductSelection(turns(history))).toBe(true);
  });

  it('ПОСЛЕ фикса: в окне сессии остаётся только re-greeting → continuesProductSelection=false', () => {
    const kept = currentSessionMessages(history, Date.parse('2026-07-07T04:25:21.000Z'));
    expect(kept.map((m) => m.text)).toEqual([
      'Здравствуйте, меня зовут Айгуль, я ИИ чат-бот. Чем могу помочь?',
    ]);
    expect(continuesProductSelection(turns(kept))).toBe(false);
  });

  it('доп.гейт: на голое «Здравствуйте» classifyIntent НЕ форсит продолжение подбора (любая пауза)', () => {
    // Даже если история про товар осталась в окне (пауза <24ч), приветствие не воскрешает тему.
    const intent = classifyIntent('Здравствуйте', turns(history));
    expect(intent.continuesSelection).toBe(false);
    expect(intent.requiresKnowledge).toBe(false);
  });

  it('короткий ответ на уточняющий вопрос (не приветствие) продолжение СОХРАНЯЕТ', () => {
    const h: ChatTurn[] = [
      { role: 'user', content: 'нужен ингалятор' },
      { role: 'assistant', content: 'Для ребёнка или взрослого?' },
    ];
    expect(classifyIntent('Ребёнку 2 года', h).continuesSelection).toBe(true);
  });
});

describe('isGreetingOnly', () => {
  it('чистые приветствия → true (ru/kz/en, вкл. родительный/женский/разговорные формы)', () => {
    for (const g of [
      'Здравствуйте', 'привет', 'Привет!', 'Добрый день', 'добрый вечер', 'Доброе утро',
      'Доброго дня', 'Доброго времени суток', 'Доброй ночи', 'Здрасте', 'Здрасьте',
      'сәлеметсіз бе', 'Сәлем', 'hello', 'hi',
    ])
      expect(isGreetingOnly(g)).toBe(true);
  });
  it('приветствие + суть → false (это не голое приветствие; без пунктуации тоже)', () => {
    for (const g of [
      'Здравствуйте, есть корсет?',
      'Привет, нужен тонометр',
      'добрый день сколько стоит ингалятор',
      'Доброго времени суток нужен ингалятор', // регресс: [\\s\\p{L}]* больше не «съедает» суть
      'доброго времени суток подскажите тонометр омрон',
      'Ребёнку 2 года',
    ])
      expect(isGreetingOnly(g)).toBe(false);
  });
});
