import { describe, expect, it } from 'vitest';
import type { ChatTurn, ToolInvocation } from '../../domain/index.js';
import {
  classifyIntent,
  containsUnderageTerm,
  continuesProductSelection,
  groundingGate,
  replaceUnderageTerms,
  sanitizeClientReply,
  sanitizeMemoryText,
  sanitizeToolText,
} from '../guardrails.js';

function gate(draft: string, userMessage: string, invocations: ToolInvocation[] = []) {
  return groundingGate({
    draft,
    intent: classifyIntent(userMessage),
    invocations,
    language: 'ru',
  });
}

describe('sanitizeClientReply', () => {
  it('режет references/docx/markdown/meta и заменяет менеджера на консультанта', () => {
    const out = sanitizeClientReply(
      '## Ответ\n- Передам менеджеру.\nВ базе знаний есть данные.\n### References\nДомашний Доктор.docx',
      'ru',
    );

    expect(out).toBe('Ответ Передам консультант. есть данные.');
    expect(out).not.toMatch(/References|docx|база знаний|менеджер/i);
  });
});

// Инцидент 2026-07-17: модель назвала «Домашний Доктор» «онлайн-магазином» — это ложь, магазин
// ФИЗИЧЕСКИЙ (ул. Ескелді би, 281, Талдыкорган). Детерминированная замена вырезает ложный эпитет
// на выходе клиенту — даже если модель его сгенерировала, до клиента он не дойдёт.
describe('sanitizeClientReply — бизнес-идентичность: НЕ онлайн-магазин (инцидент 2026-07-17)', () => {
  it('«мы — онлайн-магазин» → «мы — магазин»', () => {
    const out = sanitizeClientReply('Мы — онлайн-магазин с доставкой.', 'ru');
    expect(out).not.toMatch(/онлайн[-\s]?магазин|интернет[-\s]?магазин/i);
    expect(out).toContain('магазин');
  });

  it('«интернет-магазин» → «магазин»', () => {
    const out = sanitizeClientReply('Наш интернет-магазин работает 24/7.', 'ru');
    expect(out).not.toMatch(/интернет[-\s]?магазин/i);
    expect(out).toContain('магазин');
  });

  it('«онлайн дүкен» (kz) → «магазин»', () => {
    const out = sanitizeClientReply('Біз — онлайн дүкен.', 'kz');
    expect(out).not.toMatch(/онлайн\s+дүкен/i);
  });

  it('«online store» (en) → «магазин»', () => {
    const out = sanitizeClientReply('We are an online store.', 'ru');
    expect(out).not.toMatch(/online\s+store/i);
  });

  it('обычное «магазин» не трогается (нет ложного срабатывания)', () => {
    expect(sanitizeClientReply('Приходите в наш магазин.', 'ru')).toContain('магазин');
  });
});

describe('sanitizeMemoryText', () => {
  it('скрывает цены, остатки, бренды и stopwords из памяти', () => {
    const out = sanitizeMemoryText('Omron M2 стоил 21 900 ₸, в наличии 7 шт, менеджер отвечал.');

    expect(out).not.toMatch(/Omron|M2|21 900|7 шт|менеджер/i);
    expect(out).toContain('[бренд/модель скрыты]');
    expect(out).toContain('консультант');
  });
});

describe('containsUnderageTerm — детект возрастной лексики (раздел 25)', () => {
  it('ловит все основы и формы (регистронезависимо)', () => {
    expect(containsUnderageTerm('Подойдёт подростку')).toBe(true);
    expect(containsUnderageTerm('для подростков')).toBe(true);
    expect(containsUnderageTerm('подростковый тонометр')).toBe(true);
    expect(containsUnderageTerm('Можно ли несовершеннолетним')).toBe(true);
    expect(containsUnderageTerm('у несовершеннолетней')).toBe(true);
    expect(containsUnderageTerm('Для ТИНЕЙДЖЕРА')).toBe(true);
    expect(containsUnderageTerm('тинейджеры тоже')).toBe(true);
  });

  it('не ложно срабатывает на «до 18 лет» и нейтральном тексте', () => {
    expect(containsUnderageTerm('Подойдёт человеку до 18 лет')).toBe(false);
    expect(containsUnderageTerm('Этот тонометр в наличии')).toBe(false);
    expect(containsUnderageTerm('')).toBe(false);
    expect(containsUnderageTerm(null)).toBe(false);
    // «подросло/подрасти» (стем «подрос», без «т») не должно ловиться.
    expect(containsUnderageTerm('растение подросло за лето')).toBe(false);
  });

  it('детект стабилен при повторных вызовах (без lastIndex-эффекта)', () => {
    expect(containsUnderageTerm('подросток')).toBe(true);
    expect(containsUnderageTerm('подросток')).toBe(true);
  });
});

describe('replaceUnderageTerms — согласованная замена на «до 18 лет» (раздел 25)', () => {
  it('заменяет падежные формы существительных согласованно', () => {
    expect(replaceUnderageTerms('Этот тонометр подойдёт подростку.')).toBe(
      'Этот тонометр подойдёт человеку до 18 лет.',
    );
    expect(replaceUnderageTerms('Советую для тинейджера.')).toBe('Советую для человека до 18 лет.');
    expect(replaceUnderageTerms('Подходит для подростков.')).toBe('Подходит для людей до 18 лет.');
    expect(replaceUnderageTerms('Можно ли несовершеннолетним пользоваться?')).toBe(
      'Можно ли людям до 18 лет пользоваться?',
    );
  });

  it('сохраняет регистр первой буквы', () => {
    expect(replaceUnderageTerms('Подростку подойдёт.')).toBe('Человеку до 18 лет подойдёт.');
    expect(replaceUnderageTerms('Несовершеннолетние тоже могут.')).toBe('Люди до 18 лет тоже могут.');
  });

  it('формы вне карты (прилагательное) → канон «до 18 лет», без утечки основы', () => {
    const out = replaceUnderageTerms('подростковый тонометр');
    expect(out).toBe('до 18 лет тонометр');
    expect(containsUnderageTerm(out)).toBe(false);
  });

  it('после замены не остаётся ни одной запрещённой основы', () => {
    for (const probe of [
      'подросток',
      'подростка',
      'подростком',
      'тинейджеру',
      'несовершеннолетнего',
      'несовершеннолетняя',
      'подростковая модель',
    ]) {
      expect(containsUnderageTerm(replaceUnderageTerms(probe))).toBe(false);
    }
  });
});

describe('sanitizeClientReply / sanitizeToolText / sanitizeMemoryText — выпиливают возрастную лексику', () => {
  it('sanitizeClientReply убирает запрещённое слово на выходе клиенту', () => {
    const out = sanitizeClientReply('Этот тонометр подойдёт подростку.', 'ru');
    expect(out).toContain('до 18 лет');
    expect(containsUnderageTerm(out)).toBe(false);
  });

  it('sanitizeToolText чистит текст из retrieval/1С (слово не протекает из KB)', () => {
    const out = sanitizeToolText('Прибор рекомендован подросткам и взрослым.');
    expect(out).toBe('Прибор рекомендован людям до 18 лет и взрослым.');
    expect(containsUnderageTerm(out)).toBe(false);
  });

  it('sanitizeMemoryText чистит запрещённое слово из памяти диалога', () => {
    const out = sanitizeMemoryText('Клиент спрашивал тонометр для подростка.');
    expect(containsUnderageTerm(out)).toBe(false);
    expect(out).toContain('до 18 лет');
  });
});

describe('groundingGate', () => {
  it('блокирует цену без check_availability evidence', () => {
    const result = gate('Omron CompAir стоит 28900 ₸.', 'Сколько стоит ингалятор Omron CompAir?');

    expect(result.fallback).toBe(true);
    expect(result.reason).toBe('missing_check_availability');
    // Новое правило (2 случая): фолбэк грунт-гейта НЕ обещает передачу — честное уточнение, бот сам.
    expect(result.reply).not.toMatch(/передаю вас консультанту|передам ваш запрос консультанту/i);
    expect(result.reply).toMatch(/уточн/i);
  });

  it('пропускает цену только из check_availability при qty>0', () => {
    const invocations: ToolInvocation[] = [
      {
        name: 'check_availability',
        args: { query: 'Omron CompAir' },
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
      },
    ];

    const result = gate(
      'Ингалятор Omron CompAir есть в наличии, цена 28900 ₸.',
      'Сколько стоит ингалятор Omron CompAir?',
      invocations,
    );

    expect(result.fallback).toBe(false);
    expect(result.reply).toContain('28900 ₸');
  });

  it('блокирует цену снятого товара при qty=0', () => {
    const invocations: ToolInvocation[] = [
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
    ];

    const result = gate('Omron M2 сейчас нет, цена 21900 ₸.', 'Omron M2 сколько стоит?', invocations);

    expect(result.fallback).toBe(true);
    expect(result.reason).toBe('ungrounded_price');
  });

  it('блокирует технические характеристики без KB chunks', () => {
    const result = gate(
      'Omron M3 точнее Microlife и хранит больше измерений.',
      'Чем Omron M3 отличается от Microlife по точности?',
      [
        {
          name: 'knowledge_search',
          args: { query: 'точность Omron M3 Microlife' },
          result: { found: true, answer: 'нет характеристик', kbChunks: [] },
        },
      ],
    );

    expect(result.fallback).toBe(true);
    expect(result.reason).toBe('ungrounded_brand_model');
  });

  it('пропускает цену и наличие аналога из find_analog, когда запрошенный товар снят', () => {
    const invocations: ToolInvocation[] = [
      {
        name: 'check_availability',
        args: { query: 'Omron M2' },
        result: {
          found: false,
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
      {
        name: 'find_analog',
        args: { productRef: 'BP-OMRON-M2' },
        result: {
          analogs: [
            { productRef: 'BP-AND-UA777', name: 'Тонометр аналог', available: true, price: 12900 },
          ],
        },
      },
    ];

    const result = gate(
      'Этой модели сейчас нет. Подобрал аналог — есть в наличии, цена 12900 ₸.',
      'Тонометр Omron M2 есть? сколько стоит?',
      invocations,
    );

    expect(result.fallback).toBe(false);
    expect(result.reply).toContain('12900 ₸');
  });

  it('grounds каноничное «Сейчас нет в наличии» при qty=0 (негатив не путается с позитивом)', () => {
    const invocations: ToolInvocation[] = [
      {
        name: 'check_availability',
        args: { query: 'Omron M2' },
        result: {
          found: true,
          disposition: 'out_of_stock',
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
    ];

    const result = gate('Сейчас нет в наличии. Подобрать аналог?', 'Тонометр в наличии?', invocations);

    expect(result.fallback).toBe(false);
    expect(result.reply).toMatch(/нет в наличии/i);
  });

  it('grounds каноничное «Есть в наличии» при подтверждённом остатке', () => {
    const invocations: ToolInvocation[] = [
      {
        name: 'check_availability',
        args: { query: 'Omron CompAir' },
        result: {
          found: true,
          disposition: 'in_stock',
          items: [
            {
              productRef: 'NEB-OMRON-COMPAIR',
              name: 'Ингалятор Omron CompAir',
              category: 'небулайзер',
              brand: 'Omron',
              available: true,
              qty: 5,
              price: 28900,
            },
          ],
        },
      },
    ];

    const result = gate('Есть в наличии. Подскажу под вашу задачу?', 'Ингалятор есть?', invocations);

    expect(result.fallback).toBe(false);
  });

  it('«Секунду, уточню у консультанта» проходит как безопасный фолбэк (unknown)', () => {
    const result = gate('Секунду, уточню у консультанта.', 'Глюкометр Contour есть?');

    expect(result.fallback).toBe(false);
  });

  it('разрешает контакты только из verified contacts source', () => {
    const result = gate(
      'Адрес: ул. Ескелді би, 281. Телефон: 8 728 223 33 85. WhatsApp: +7 708 4272 414.',
      'Какой адрес и телефон?',
      [{ name: 'knowledge_search', args: { query: 'контакты' }, result: { found: true, answer: 'контакты', kbChunks: ['контактов в KB нет'] } }],
    );

    expect(result.fallback).toBe(false);
  });

  it('ВСЕГДА ОТВЕЧАЙ САМ: инфо-вопрос с ПУСТОЙ базой не уходит в передачу (empty_knowledge снят)', () => {
    // Прод-баг: «что такое X» при пустом ответе базы знаний уходило в ложную передачу
    // (empty_knowledge). Теперь информационный вопрос бот отвечает сам по смыслу/общим знаниям.
    const result = gate(
      'Небулайзер превращает лекарство в аэрозоль для вдыхания, бывают компрессорные и ультразвуковые. Подсказать модель под вашу задачу?',
      'что такое небулайзер?',
      [
        {
          name: 'knowledge_search',
          args: { query: 'что такое небулайзер' },
          result: { found: true, answer: '', kbChunks: [] },
        },
      ],
    );

    expect(result.fallback).toBe(false);
    expect(result.reply).toMatch(/небулайзер/i);
    expect(result.reply).not.toMatch(/передам ваш запрос консультанту/i);
  });

  it('ВСЕГДА ОТВЕЧАЙ САМ: общий инфо-вопрос (категория вне PRODUCT_RE) с общим объяснением — без передачи', () => {
    // «бандаж/корсет» нет в PRODUCT_RE, общий ответ содержит «отлича…» (TECH_CLAIM_RE) — раньше это
    // глушилось в ungrounded_technical_claim. Теперь общий инфо-вопрос (asksGeneralInfo) бот ведёт сам.
    const result = gate(
      'Бандаж мягко поддерживает и фиксирует, корсет жёстче и сильнее ограничивает движения — этим и отличаются.',
      'что такое бандаж и чем отличается от корсета?',
    );

    expect(result.fallback).toBe(false);
    expect(result.reply).not.toMatch(/передам ваш запрос консультанту/i);
  });

  it('ЗАЩИТА СОХРАНЕНА: конкретная модель в инфо-вопросе всё равно требует KB (бренд/модель)', () => {
    // Релакс для информационных вопросов НЕ снимает анти-галлюцинацию КОНКРЕТИКИ: характеристики
    // названной модели без KB-подтверждения по-прежнему блокируются (ungrounded_brand_model).
    const result = gate(
      'Omron M3 точнее Microlife и хранит больше измерений.',
      'чем Omron M3 отличается от Microlife?',
      [
        {
          name: 'knowledge_search',
          args: { query: 'Omron M3 Microlife' },
          result: { found: true, answer: 'нет характеристик', kbChunks: [] },
        },
      ],
    );

    expect(result.fallback).toBe(true);
    expect(result.reason).toBe('ungrounded_brand_model');
  });
});

describe('эскалация — ТОЛЬКО 2 случая: ассортимент-вопрос бот ведёт сам (2026-06-23)', () => {
  it('classifyIntent: «какие ингаляторы есть?» — ассортимент, НЕ запрос наличия', () => {
    const intent = classifyIntent('какие ингаляторы есть?');
    // «есть» здесь не должно трактоваться как запрос наличия → 1С не форсим, в передачу не уводим.
    expect(intent.asksAvailability).toBe(false);
    expect(intent.asksGeneralInfo).toBe(true);
    expect(intent.asksProductInfo).toBe(true);
  });

  it('classifyIntent: конкретная модель «есть Omron M2 в наличии?» — остаётся запросом наличия (1С)', () => {
    const intent = classifyIntent('есть Omron M2 в наличии?');
    expect(intent.asksAvailability).toBe(true);
  });

  it('«какие ингаляторы есть?» с ответом-перечнем без check_availability → бот отвечает сам (без передачи)', () => {
    const result = gate(
      'Бывают компрессорные и меш-небулайзеры: компрессорные мощнее и универсальнее, меш — тише и портативнее. Подсказать под вашу задачу?',
      'какие ингаляторы есть?',
    );
    expect(result.fallback).toBe(false);
    expect(result.reply).not.toMatch(/передаю вас консультанту|передам ваш запрос консультанту/i);
  });

  it('«посоветуй тонометр для пожилого»: бытовое «есть … модели» в подборе не глушится в фолбэк', () => {
    const result = gate(
      'Для пожилого удобнее автоматический тонометр на плечо с крупным дисплеем. Есть модели с озвучкой результата. Подобрать под бюджет?',
      'посоветуй тонометр для пожилого',
    );
    expect(result.fallback).toBe(false);
    expect(result.reply).not.toMatch(/передаю вас консультанту|передам ваш запрос консультанту/i);
  });

  it('ЗАЩИТА СОХРАНЕНА: выдуманное «в наличии» в подборе всё равно блокируется (анти-фабрикация)', () => {
    // Голое «есть» в подборе не глушим, но ЯВНОЕ «в наличии» без 1С — ловим (STRICT_STOCK_CLAIM_RE).
    const result = gate('Тонометр на плечо в наличии, берите.', 'нужен тонометр для дома');
    expect(result.fallback).toBe(true);
  });
});

describe('groundingGate — розничная цена (фича 2026-07-02): живая форма результата и округлённые тысячи', () => {
  const liveInStock = (retailPrice?: number): ToolInvocation => ({
    name: 'check_availability',
    args: { query: 'ингалятор b.well' },
    result: {
      found: true,
      disposition: 'in_stock',
      product: { productRef: 'p1', name: 'Ингалятор B.Well WN-118' },
      ...(retailPrice !== undefined
        ? { retailPrice, pricePhrase: `${retailPrice} тенге` }
        : { priceMissing: true }),
    },
  });
  const liveRange = (min: number, max: number, count: number): ToolInvocation => ({
    name: 'check_availability',
    args: { query: 'тонометр' },
    result: {
      found: true,
      disposition: 'ambiguous',
      candidates: ['Тонометр LD2', 'Тонометр Omron M1'],
      categoryPriceRange: { min, max, count },
      pricePhrase: 'примерно от 12 до 44 тысяч тенге',
    },
  });

  it('classifyIntent: казахские маркеры цены → asksPrice + requiresAvailability', () => {
    for (const probe of ['ингалятор қанша тұрады?', 'бағасы қанша?', 'құны қандай?', 'теңгемен айтыңыз']) {
      const intent = classifyIntent(probe);
      expect(intent.asksPrice, probe).toBe(true);
      expect(intent.requiresAvailability, probe).toBe(true);
    }
  });

  it('живая форма: точная цена из retailPrice проходит; «примерно N тысяч» того же товара — тоже', () => {
    expect(
      gate('Есть в наличии, 25 900 тенге.', 'Сколько стоит ингалятор B.Well?', [liveInStock(25900)])
        .fallback,
    ).toBe(false);
    expect(
      gate('Есть в наличии, примерно 26 тысяч тенге.', 'Сколько стоит ингалятор B.Well?', [
        liveInStock(25900),
      ]).fallback,
    ).toBe(false);
  });

  it('диапазон по категории: «Да, есть … от 12 до 44 тысяч тенге» проходит (цена + наличие)', () => {
    const result = gate(
      'Да, есть. Цена примерно от 12 до 44 тысяч тенге — под вашу задачу поможем подобрать.',
      'У вас есть тонометры?',
      [liveRange(12000, 44000, 29)],
    );
    expect(result.fallback).toBe(false);
  });

  it('выдуманный диапазон блокируется: evidence 12000–44000, ответ «от 40 до 50 тысяч»', () => {
    const result = gate(
      'Да, есть, примерно от 40 до 50 тысяч тенге.',
      'У вас есть тонометры?',
      [liveRange(12000, 44000, 29)],
    );
    expect(result.fallback).toBe(true);
    expect(result.reason).toBe('ungrounded_price');
  });

  it('цена при priceMissing (в результате цены нет) блокируется', () => {
    const result = gate(
      'Есть в наличии, стоит 15 000 тенге.',
      'Сколько стоит ингалятор B.Well?',
      [liveInStock()],
    );
    expect(result.fallback).toBe(true);
    expect(result.reason).toBe('ungrounded_price');
  });

  it('не-денежный диапазон «от 5 до 10 дней» не считается ценой и не глушится', () => {
    const result = gate(
      'Доставка обычно занимает от 5 до 10 дней.',
      'Как быстро довезёте?',
      [],
    );
    expect(result.fallback).toBe(false);
  });

  it('sanitizeMemoryText прячет новые ценовые форматы (тысячи/диапазон/kz)', () => {
    for (const probe of [
      'Цена примерно от 12 до 44 тысяч тенге.',
      'Стоит примерно 26 тысяч тенге.',
      'Бағасы шамамен 60 мың теңге.',
    ]) {
      const out = sanitizeMemoryText(probe);
      expect(out, probe).toContain('[цена скрыта]');
      expect(/\d/.test(out), probe).toBe(false);
    }
  });
});

describe('classifyIntent — фиксы regex (баг 2026-07-02): мн. число цены, «тг» без ложных срабатываний, новые категории', () => {
  it('«сколько стоят …» (мн. число) и «сколько это стоит» → asksPrice=true', () => {
    expect(classifyIntent('Сколько стоят тонометры?').asksPrice).toBe(true);
    expect(classifyIntent('А сколько это стоит?').asksPrice).toBe(true);
    expect(classifyIntent('Сколько будет стоить доставка?').asksPrice).toBe(true);
  });

  it('«тг» с границей слова: «отгрузка»/«постгарантийный» НЕ считаются вопросом цены', () => {
    expect(classifyIntent('Когда отгрузка тонометра?').asksPrice).toBe(false);
    expect(classifyIntent('Это постгарантийное обслуживание?').asksPrice).toBe(false);
    expect(classifyIntent('Цена 5000 тг за штуку').asksPrice).toBe(true);
  });

  it('новые категории (корсет/ходунки/коляска/костыли) распознаются как товар для наличия', () => {
    for (const probe of ['Есть у вас корсет?', 'Есть ходунки?', 'Есть коляска инвалидная?', 'Есть костыли?']) {
      expect(classifyIntent(probe).asksAvailability, probe).toBe(true);
    }
  });
});

describe('continuesProductSelection / classifyIntent(text, history) — фикс инцидента 2026-07-02 (Vertex/Gemini)', () => {
  // Реальный провальный диалог: клиент отвечает на уточняющий вопрос бота без товарного слова
  // («Ребенку 2 года»), делает опечатку в товаре («ингплятор»), либо эхом повторяет вопрос бота
  // («Тип изделия»). Ни одно из этих сообщений само по себе не матчит PRODUCT_RE/TECH_QUERY_RE —
  // без учёта истории classifyIntent требовал бы 'auto', и модель годна ответить без
  // knowledge_search, что ловится output-гейтом ungrounded_technical_claim (ложный safeFallback).
  const clarifyingQuestion: ChatTurn = {
    role: 'assistant',
    content: 'Чтобы подобрать лучший вариант, для кого ищете ингалятор: для взрослого или ребёнка?',
  };
  const productMention: ChatTurn = { role: 'user', content: 'Мне нужен ингалятор. Подскажите хороший.' };

  it('короткий контекстный ответ без товарного слова после уточняющего вопроса → форс knowledge_search', () => {
    const history: ChatTurn[] = [productMention, clarifyingQuestion];
    expect(continuesProductSelection(history)).toBe(true);
    expect(classifyIntent('Ребенку 2 года', history).requiresKnowledge).toBe(true);
    expect(classifyIntent('Ребенку 2 года', history).continuesSelection).toBe(true);
  });

  it('опечатка в товарном слове («ингплятор») после уточняющего вопроса → форс knowledge_search', () => {
    const history: ChatTurn[] = [productMention, clarifyingQuestion];
    expect(
      classifyIntent('Мнн нужен хороший ингплятор. С насадками. У ребенка ларингит', history)
        .requiresKnowledge,
    ).toBe(true);
  });

  it('клиент эхом повторяет вопрос бота («Тип изделия») → форс knowledge_search', () => {
    const history: ChatTurn[] = [
      productMention,
      clarifyingQuestion,
      { role: 'user', content: 'Ребенку 2 года' },
      {
        role: 'assistant',
        content: 'Давайте уточню, чтобы помочь точнее — расскажите, что именно вас интересует?',
      },
    ];
    expect(classifyIntent('Тип изделия', history).requiresKnowledge).toBe(true);
  });

  it('без истории (или без вызова с историей) поведение НЕ меняется — обратная совместимость', () => {
    expect(continuesProductSelection(undefined)).toBe(false);
    expect(continuesProductSelection([])).toBe(false);
    expect(classifyIntent('Ребенку 2 года').requiresKnowledge).toBe(false);
    expect(classifyIntent('Ребенку 2 года').continuesSelection).toBe(false);
  });

  it('последний ход ассистента НЕ вопрос (финальный ответ, не уточнение) → НЕ форсит', () => {
    const history: ChatTurn[] = [
      productMention,
      { role: 'assistant', content: 'Хорошо, подобрали для вас компрессорный небулайзер.' },
    ];
    expect(continuesProductSelection(history)).toBe(false);
    expect(classifyIntent('Спасибо, беру', history).requiresKnowledge).toBe(false);
  });

  it('товар не фигурировал в истории → уточняющий вопрос НЕ про товар (например, город) не форсит', () => {
    const history: ChatTurn[] = [
      { role: 'assistant', content: 'В каком вы городе, чтобы посчитать доставку?' },
    ];
    expect(continuesProductSelection(history)).toBe(false);
  });

  it('явный интент этого же сообщения (цена/наличие/тех.вопрос) продолжает работать при передаче истории', () => {
    const history: ChatTurn[] = [productMention, clarifyingQuestion];
    const intent = classifyIntent('Сколько стоит Omron M2?', history);
    expect(intent.asksPrice).toBe(true);
    expect(intent.requiresAvailability).toBe(true);
  });
});
