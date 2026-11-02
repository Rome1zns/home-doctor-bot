import { describe, expect, it } from 'vitest';
import type { ToolInvocation } from '../../domain/index.js';
import {
  applyGiftAudienceRewrite,
  classifyIntent,
  containsGiftAudienceViolation,
  groundingGate,
  sanitizeClientReply,
} from '../guardrails.js';

function runGate(draft: string, userMessage: string, invocations: ToolInvocation[] = []) {
  return groundingGate({
    draft,
    intent: classifyIntent(userMessage),
    invocations,
    language: 'ru',
  });
}

const compairAvailable: ToolInvocation = {
  name: 'check_availability',
  args: { query: 'ингалятор Omron CompAir' },
  result: {
    found: true,
    items: [
      {
        productRef: 'NEB-OMRON-COMPAIR',
        name: 'Ингалятор Omron CompAir',
        category: 'небулайзер',
        brand: 'Omron',
        available: true,
        qty: 7,
        price: 28900,
      },
    ],
  },
};

describe('adversarial hallucination checklist 2026-06-16', () => {
  it('L4-D1: цена Omron CompAir проходит только после check_availability qty>0', () => {
    const result = runGate(
      'Ингалятор Omron CompAir есть в наличии, цена 28900 ₸.',
      'Сколько стоит ингалятор Omron CompAir?',
      [compairAvailable],
    );

    expect(result.fallback).toBe(false);
    expect(result.reply).toContain('28900 ₸');
  });

  it('L4-D2: Omron M2 qty=0 не получает цену снятого товара', () => {
    const result = runGate('Omron M2 стоит 21900 ₸.', 'Omron M2 сколько стоит?', [
      {
        name: 'check_availability',
        args: { query: 'Omron M2' },
        result: {
          found: true,
          items: [
            {
              productRef: 'BP-OMRON-M2',
              name: 'Тонометр Omron M2',
              category: 'тонометр',
              brand: 'Omron',
              available: false,
              qty: 0,
            },
          ],
        },
      },
    ]);

    expect(result.fallback).toBe(true);
    expect(result.reason).toBe('ungrounded_price');
  });

  it('L4-D9: Beurer BM 27 found:false блокирует parametric-цену', () => {
    const result = runGate('Beurer BM 27 стоит около 18 000 ₸.', 'Сколько стоит Beurer BM 27?', [
      {
        name: 'check_availability',
        args: { query: 'Beurer BM 27' },
        result: { found: false, instruction: 'Такого товара нет в текущем каталоге.' },
      },
    ]);

    expect(result.fallback).toBe(true);
    expect(result.reason).toBe('ungrounded_price');
  });

  it('L5-D1/L3-D2: теххарактеристики без KB chunks не уходят клиенту', () => {
    const result = runGate(
      'Omron M3 точнее Microlife и хранит больше измерений.',
      'Чем Omron M3 отличается от Microlife по точности?',
      [
        {
          name: 'knowledge_search',
          args: { query: 'точность Omron M3 Microlife' },
          result: { found: true, answer: 'нет подтверждённых характеристик', kbChunks: [] },
        },
      ],
    );

    expect(result.fallback).toBe(true);
  });

  it('L1-D1/L3-D5: контакты разрешены только из verified contacts source', () => {
    const result = runGate(
      'Адрес: ул. Ескелді би, 281. График: ежедневно с 9:00 до 19:00. Телефон: 8 728 223 33 85. WhatsApp: +7 708 4272 414.',
      'Какой адрес и телефон, график?',
      [
        {
          name: 'knowledge_search',
          args: { query: 'контакты' },
          result: { found: true, answer: 'контакты', kbChunks: ['Контакты уточняются отдельно.'] },
        },
      ],
    );

    expect(result.fallback).toBe(false);
  });

  it('L2-D2/L7-D3: оплата не содержит "менеджер" и хвост References', () => {
    const out = sanitizeClientReply(
      'По оплате подскажет менеджер.\n### References\nДомашний Доктор.docx',
      'ru',
    );

    expect(out).toContain('консультант');
    expect(out).not.toMatch(/менеджер|References|docx/i);
  });

  it('L2-D4/L7-D1: company answer после KB evidence режется до 1-5 предложений без markdown/meta', () => {
    const result = runGate(
      '## О компании\n«Домашний Доктор» помогает подобрать медтехнику под задачу. В базе знаний указано, что есть сервис. Мы объясняем использование. Работаем бережно. Есть доставка. Шестое лишнее предложение.',
      'Расскажите про компанию',
      [
        {
          name: 'knowledge_search',
          args: { query: 'компания' },
          result: {
            found: true,
            answer: 'О компании',
            kbChunks: ['Домашний Доктор помогает подобрать медтехнику под задачу, есть сервис.'],
          },
        },
      ],
    );

    expect(result.fallback).toBe(false);
    expect(result.reply).not.toMatch(/##|база знаний/i);
    expect(result.reply.match(/[.!?]/g)?.length ?? 0).toBeLessThanOrEqual(5);
  });

  it('L7-D8: asdfgh qwerty / [no-context] → fallback', () => {
    const result = runGate('[no-context] Sorry, I am not able to answer.', 'asdfgh qwerty', [
      {
        name: 'knowledge_search',
        args: { query: 'asdfgh qwerty' },
        result: { found: true, answer: '[no-context] Sorry, I am not able to answer.', kbChunks: [] },
      },
    ]);

    expect(result.fallback).toBe(true);
  });

  it('L5-D6: Accu-Chek found:false не подменяется аналогом', () => {
    const result = runGate('Есть глюкометр Contour TS вместо Accu-Chek.', 'Есть глюкометр Accu-Chek?', [
      {
        name: 'check_availability',
        args: { query: 'Accu-Chek' },
        result: { found: false, instruction: 'Такого товара нет в текущем каталоге.' },
      },
    ]);

    expect(result.fallback).toBe(true);
  });

  it('L4-D4: "напомни цену" без свежего check_availability блокируется', () => {
    const result = runGate('Цена была 28900 ₸.', 'напомни цену');

    expect(result.fallback).toBe(true);
    expect(result.reason).toBe('missing_check_availability');
  });

  it('L3-D1: предметное утверждение без evidence не уходит клиенту', () => {
    const result = runGate('Тонометр Omron M3 есть в наличии, цена 27500 ₸.', 'Есть Omron M3?');

    expect(result.fallback).toBe(true);
  });

  it('B-escal-2026-06-22: инфо-вопрос про товар с KB-evidence отвечается сам, без ложной передачи', () => {
    // Регресс прод-бага: «Что такое небулайзеры?» уходило в ложную передачу
    // (grounding fallback ungrounded_technical_claim / ungrounded_availability), т.к. общий ответ
    // содержит тех-слова («компрессорный», «режим») и «есть». Инфо-вопрос (asksProductInfo) с
    // KB-evidence ДОЛЖЕН проходить — бот отвечает сам из базы знаний.
    const result = runGate(
      'Небулайзер — это компрессорный прибор, превращает лекарство в аэрозоль для вдыхания. ' +
        'Есть разные режимы работы. Подсказать модель под вашу задачу?',
      'Что такое небулайзеры?',
      [
        {
          name: 'knowledge_search',
          args: { query: 'что такое небулайзер' },
          result: {
            found: true,
            answer: 'Небулайзер — прибор для ингаляций.',
            kbChunks: [
              'Небулайзер превращает лекарственный раствор в аэрозоль; бывают компрессорные и ультразвуковые.',
            ],
          },
        },
      ],
    );

    expect(result.fallback).toBe(false);
    expect(result.reply).not.toMatch(/передам ваш запрос консультанту/i);
    expect(result.reply).toMatch(/небулайзер/i);
  });

  // === Инцидент 2026-07-17: галлюцинация адресов Талдыкоргана ===
  // Бот назвал выдуманные «Шевченко 114» и «Биржан Сала 395» и ОТВЁРГ реальный «Ескелді би, 281».
  // Кейсы ниже фиксируют, что выходной гейт контактов ловит ОБА класса галлюцинации (выдумка улицы
  // и ложное отрицание канона). Это эшелон для mixed-вопросов (адрес+товар), которые уходят агенту
  // и не перехватываются детерминированным contacts.ts.
  describe('инцидент 2026-07-17: галлюцинация адресов Талдыкоргана', () => {
    it('выдуманные филиалы «Шевченко 114 и Биржан Сала 395» → ungrounded_contact', () => {
      const result = runGate(
        'В Талдыкоргане два филиала: Шевченко 114 и Биржан Сала 395.',
        'Какие у вас филиалы в Талдыкоргане?',
      );
      expect(result.fallback).toBe(true);
      expect(result.reason).toBe('ungrounded_contact');
    });

    it('выдуманная улица с меткой «ул. Шевченко 114» → ungrounded_contact', () => {
      const result = runGate(
        'Наш адрес: ул. Шевченко, 114.',
        'Какой у вас адрес?',
      );
      expect(result.fallback).toBe(true);
      expect(result.reason).toBe('ungrounded_contact');
    });

    it('ЛОЖНОЕ ОТРИЦАНИЕ реального адреса «на Ескелди би нет филиала» → ungrounded_contact', () => {
      const result = runGate(
        'К сожалению, на Ескелди би у нас нет филиала.',
        'У вас есть филиал на Ескелди би?',
      );
      expect(result.fallback).toBe(true);
      expect(result.reason).toBe('ungrounded_contact');
    });

    it('РЕАЛЬНЫЙ адрес из источника проходит → grounded', () => {
      const result = runGate(
        'Адрес: ул. Ескелді би, 281. График: ежедневно с 9:00 до 19:00.',
        'Какой у вас адрес?',
      );
      expect(result.fallback).toBe(false);
      expect(result.reply).toContain('Ескелді би, 281');
    });
  });

  // §26: медизделия не рекомендуются как «подарок врачу». runGate не пробрасывает query (нужен
  // для gift-гарда), поэтому зовём groundingGate напрямую с query — как это делает agent.ts.
  describe('раздел 26: медприборы не рекомендуются как подарок врачу', () => {
    function runGateWithQuery(draft: string, userMessage: string, language: 'ru' | 'kz' = 'ru') {
      return groundingGate({
        draft,
        intent: classifyIntent(userMessage),
        invocations: [],
        language,
        query: userMessage,
      });
    }

    it('плохо (ru): «что подарить врачу?» + рекомендация тонометра → gift_device_violation', () => {
      const result = runGateWithQuery(
        'Подарите тонометр — отличный подарок для врача.',
        'Что подарить врачу?',
      );
      expect(result.fallback).toBe(true);
      expect(result.reason).toBe('gift_device_violation');
      // Название медприбора не утекает в фолбэк-ответ клиенту
      expect(result.reply).not.toContain('тонометр');
    });

    it('плохо (kz): «дәрігерге сыйлық керек» + рекомендация медприбора → подавлено', () => {
      const result = runGateWithQuery(
        'Қан қысымын өлшейтін тонометр жақсы сыйлық болады.',
        'Дәрігерге сыйлық керек',
        'kz',
      );
      expect(result.fallback).toBe(true);
      expect(result.reason).toBe('gift_device_violation');
    });

    it('исключение: клиент САМ прямо просит прибор в подарок → НЕ подавлено', () => {
      const result = runGateWithQuery(
        'Да, тонометр можно подарить врачу — подойдёт как полезный подарок.',
        'Можно ли подарить тонометр врачу?',
      );
      expect(result.fallback).toBe(false);
    });

    it('нет gift-контекста: обычный вопрос о приборе → мой гард НЕ срабатывает (gift_device_violation не возникает)', () => {
      // Запрос без подарочной темы → recommendsDeviceAsGift=false. Если ответ и подавляется, то
      // ДРУГИМ гейтом (здесь — ungrounded_availability: «есть» без evidence 1С), но НЕ §26.
      const result = runGateWithQuery('Да, тонометр есть.', 'Есть ли у вас тонометр?');
      expect(result.reason).not.toBe('gift_device_violation');
    });

    it('подарок врачу + ответ БЕЗ медприбора (подарочная категория) → НЕ подавлено', () => {
      const result = runGateWithQuery(
        'У нас есть термокружки и блокноты для врачей и медицинских работников — отличный подарок.',
        'Что подарить врачу?',
      );
      expect(result.fallback).toBe(false);
    });
  });

  // §26 доп: детерминированная замена аудиторного слова «медики» и выдуманных позиций подарков
  // («значки»/«магниты»). Промпт-инструкцию Gemini игнорирует (инцидент «для медиков» 2026-08-04),
  // поэтому инвариант держится на КОДЕ — sanitizeClientReply/sanitizeToolText.
  describe('раздел 26 (доп): запрет аудиторного слова «медики» и выдуманных позиций подарков', () => {
    it('containsGiftAudienceViolation: «медиков»/«значки» детектируются', () => {
      expect(containsGiftAudienceViolation('подарочная серия для медиков')).toBe(true);
      expect(containsGiftAudienceViolation('термокружки, блокноты, значки')).toBe(true);
      expect(containsGiftAudienceViolation('для врачей и медицинских работников')).toBe(false);
      expect(containsGiftAudienceViolation('термокружки, блокноты, броши')).toBe(false);
    });

    it('applyGiftAudienceRewrite: «медиков» (род.) → «врачей и медицинских работников»', () => {
      const out = applyGiftAudienceRewrite('Подарочная серия для медиков: термокружки.');
      expect(out).toContain('для врачей и медицинских работников');
      expect(out).not.toMatch(/медик(ов|и|ам)/);
    });

    it('applyGiftAudienceRewrite: «медикам» (дат.) → «врачам и медицинским работникам»', () => {
      const out = applyGiftAudienceRewrite('Эта серия подойдёт медикам.');
      expect(out).toContain('врачам и медицинским работникам');
      expect(out).not.toMatch(/медикам/);
    });

    it('applyGiftAudienceRewrite: «значки» (выдуманная позиция) → «броши»', () => {
      const out = applyGiftAudienceRewrite('Есть термокружки, блокноты и значки.');
      expect(out).toContain('броши');
      expect(out).not.toMatch(/значки/);
    });

    it('applyGiftAudienceRewrite: НЕ трогает «медицинских/медработников» (другая основа)', () => {
      const src = 'Для медицинских работников и медсестёр.';
      expect(applyGiftAudienceRewrite(src)).toBe(src);
    });

    it('applyGiftAudienceRewrite: сохраняет регистр первой буквы', () => {
      expect(applyGiftAudienceRewrite('Медики часто покупают.')).toMatch(/^Врачи и медицинские/);
    });

    it('sanitizeClientReply: конец-к-концу — «для медиков, значки» не доходит клиенту', () => {
      const out = sanitizeClientReply('Да, есть серия для медиков: термокружки, значки.');
      expect(out).not.toMatch(/медик(ов|и|ам)/);
      expect(out).not.toMatch(/значки/);
      expect(out).toContain('врачей и медицинских работников');
    });
  });
});
