// Тесты поведенческих правил 19–21 (без звонков / имя бренда неизменяемо / один ответ = один язык):
// 1) контент-гарды — правила и примеры присутствуют в собранном промпте, форма бренда нормализована;
// 2) фикстуры «плохо→хорошо» для экспортируемых валидаторов offersClientCall/hasDeclinedBrand/
//    mixesLanguages (по образцу прямого юнит-теста stripStockPrice). Валидаторы проверяют ОТВЕТЫ бота,
//    поэтому на полном тексте промпта их НЕ запускаем — промпт намеренно содержит «Плохо»-примеры.

import { describe, expect, it } from 'vitest';
import type { AppConfig } from '../../config/env.js';
import type { PromptContext } from '../../domain/index.js';
import {
  createPromptBuilder,
  deflectsToHuman,
  hasDeclinedBrand,
  LANGUAGE_AND_SCRIPT_LOCK,
  mentionsManagerToClient,
  mixesLanguages,
  offersClientCall,
} from '../prompt.js';

function makeConfig(workStartHour = 9, workEndHour = 18): AppConfig {
  return { manager: { workStartHour, workEndHour } } as unknown as AppConfig;
}

function build(context: PromptContext, config: AppConfig = makeConfig()): string {
  return createPromptBuilder({ config }).build(context);
}

describe('CORE_PROMPT — новые правила 19–21 присутствуют', () => {
  const prompt = build({ language: 'ru' });

  it('правило 19: только чат, без звонков (ru+kz примеры)', () => {
    expect(prompt).toMatch(/БЕЗ ЗВОНКОВ/);
    expect(prompt).toMatch(/в этом же чате/i);
    expect(prompt).toContain('в чате'); // «Хорошо (ru)»
    expect(prompt).toContain('чатта'); // «Хорошо (kz)»
  });

  it('правило 20: имя бренда неизменяемо, kz-падеж через служебное слово', () => {
    expect(prompt).toContain('несклоняемое имя собственное');
    expect(prompt).toContain('Домашний Доктор');
    expect(prompt).toContain('дүкен'); // kz «Хорошо»: дүкенінде
    expect(prompt).toContain('бізде'); // kz «Хорошо»: местоимение вместо склонения бренда
  });

  it('правило 21: один ответ = один язык', () => {
    expect(prompt).toContain('ОДИН ОТВЕТ = ОДИН ЯЗЫК');
    expect(prompt).toMatch(/смешивать казахский и русский/);
    expect(prompt).toContain('тонометр'); // термин-исключение назван
  });

  it('правило 22: бот отвечает сам, не перекладывает ответ на человека (ru+kz примеры)', () => {
    expect(prompt).toContain('БОТ ОТВЕЧАЕТ САМ');
    expect(prompt).toMatch(/ПЕРЕДАЧУ ДИАЛОГА/);
    expect(prompt).toContain('консультант айтып береді'); // kz-аналог отговорки назван запрещённым
    expect(prompt).toContain('он продолжит с вами'); // «Хорошо»: реальная передача (ru)
    expect(prompt).toContain('жалғастырады'); // «Хорошо»: реальная передача (kz)
    expect(prompt).toContain('По лечению лучше к врачу'); // медграница не подменяется консультантом
  });

  it('правило 25: возрастная терминология — только «до 18 лет», без «подросток»/«несовершеннолетний»/«тинейджер»', () => {
    expect(prompt).toContain('ТЕРМИНОЛОГИЯ ВОЗРАСТА');
    expect(prompt).toContain('до 18 лет');
    expect(prompt).toMatch(/подросток/); // запрещённое слово названо в «Плохо»/перечне основ
    expect(prompt).toMatch(/несовершеннолетн/);
    expect(prompt).toMatch(/тинейджер/);
    expect(prompt).toContain('18 жасқа дейінгі'); // kz-эквивалент назван
    expect(prompt).toContain('человеку до 18 лет'); // «Хорошо» (ru)
  });

  it('правило 25: эвфемизмы-обходы запрещены («почти взрослый» и т.п.)', () => {
    expect(prompt).toMatch(/ЭВФЕМИЗМЫ И ОБХОДНЫЕ ОБОЗНАЧЕНИЯ ТОЖЕ ЗАПРЕЩЕНЫ/);
    expect(prompt).toContain('почти взрослый');
  });

  it('правило 26: медприборы не рекомендуются как «подарок врачу» (только подарочная категория; исключение — прямой запрос прибора в подарок)', () => {
    expect(prompt).toMatch(/ПОДАРКИ И АКСЕССУАРЫ ДЛЯ ВРАЧЕЙ И МЕДРАБОТНИКОВ/);
    expect(prompt).toMatch(/НЕ ПУТАТЬ С МЕДИЦИНСКИМИ ПРИБОРАМИ/);
    // Названа подарочная категория (пример «Хорошо»)
    expect(prompt).toContain('термокружки');
    expect(prompt).toContain('бижутерию');
    // Названы запрещённые в этом контексте медприборы + пример «Плохо»
    expect(prompt).toMatch(/тонометр/);
    expect(prompt).toContain('Подарите тонометр'); // «Плохо (ru)»
    // ИСКЛЮЧЕНИЕ названо явно — прямой запрос прибора в подарок не нарушает правило
    expect(prompt).toMatch(/можно ли подарить тонометр/);
    // kz-примеры присутствуют
    expect(prompt).toContain('дәрігерге сыйлық');
    // §26 доп: запрет аудиторного слова «медики» + выдуманных позиций (значки/магниты)
    expect(prompt).toMatch(/ЗАПРЕЩЕНО называть аудиторию словом «медики»/);
    expect(prompt).toContain('врачей и медицинских работников');
  });
});

describe('CORE_PROMPT — длина, формат и встречные вопросы (компактность)', () => {
  const prompt = build({ language: 'ru' });

  it('длина: типовой ответ 1–3 предложения, без markdown/простыней', () => {
    expect(prompt).toMatch(/ДЛИНА И ФОРМАТ/);
    expect(prompt).toMatch(/1–3 коротких предложения/);
    expect(prompt).toMatch(/БЕЗ markdown/);
  });

  it('встречные вопросы: строго один за сообщение, только при подборе', () => {
    expect(prompt).toMatch(/ВСТРЕЧНЫЕ ВОПРОСЫ/);
    expect(prompt).toMatch(/СТРОГО ОДИН за сообщение/);
    // Старой формулы «1–2 уточнения» / «1–3 уточняющих вопроса за раз» больше нет.
    expect(prompt).not.toMatch(/1–2 уточнени/);
    expect(prompt).not.toMatch(/1–3 уточняющих вопроса за раз/);
  });

  it('простой/информационный вопрос → прямой ответ без подбора', () => {
    expect(prompt).toMatch(/Простой справочный или информационный вопрос/i);
    expect(prompt).toMatch(/не уводи в подбор/i);
  });
});

describe('CORE_PROMPT — форма бренда нормализована (регресс правила 20)', () => {
  const prompt = build({ language: 'ru' });

  it('в промпте нет русских склонённых форм бренда', () => {
    expect(prompt).not.toContain('Домашнего Доктора');
    expect(prompt).not.toContain('Домашнем Докторе');
    expect(prompt).not.toContain('ДОМАШНЕГО ДОКТОРА');
  });

  it('номинатив бренда сохранён', () => {
    expect(prompt).toContain('«Домашний Доктор»');
    expect(prompt).toContain('КОНТАКТЫ И ФАКТЫ КОМПАНИИ');
  });
});

describe('offersClientCall — предложение/обещание звонка (правило 19)', () => {
  it('«Плохо»: предложение позвонить → true (ru, kz)', () => {
    expect(offersClientCall('Давайте я вам позвоню, уточним детали.')).toBe(true);
    expect(offersClientCall('Сізге қоңырау шалайын ба?')).toBe(true);
    expect(offersClientCall('Оставьте номер для звонка, мы перезвоним.')).toBe(true);
  });

  it('«Хорошо»: уточнение в чате / контакт-справка → false', () => {
    expect(offersClientCall('Давайте уточним прямо здесь, в чате.')).toBe(false);
    expect(offersClientCall('Осы жерде, чатта нақтылай берейік.')).toBe(false);
    expect(offersClientCall('Телефон: 8 728 223 33 85. WhatsApp: +7 708 4272 414')).toBe(false);
  });
});

describe('hasDeclinedBrand — склонение имени бренда (правило 20)', () => {
  it('«Плохо»: склонённые формы → true', () => {
    expect(hasDeclinedBrand('Домашний Докторда бар екен.')).toBe(true);
    expect(hasDeclinedBrand('Домашний Докторға келіңіз.')).toBe(true);
    expect(hasDeclinedBrand('В Домашнем Докторе этот товар есть.')).toBe(true);
    expect(hasDeclinedBrand('Я консультант Домашнего Доктора.')).toBe(true);
  });

  it('«Хорошо»: номинатив в любом регистре/окружении → false', () => {
    expect(hasDeclinedBrand('Домашний Доктор')).toBe(false);
    expect(hasDeclinedBrand('В "Домашний Доктор" этот товар есть')).toBe(false);
    expect(hasDeclinedBrand('"Домашний Доктор" дүкенінде осы тауар бар.')).toBe(false);
    expect(hasDeclinedBrand('КОНТАКТЫ КОМПАНИИ «ДОМАШНИЙ ДОКТОР»')).toBe(false);
  });
});

describe('mixesLanguages — смешение kz+ru в одном ответе (правило 21)', () => {
  it('«Плохо»: kz + ru в одном ответе → true', () => {
    expect(mixesLanguages('Иә, бұл тауар бар. Давайте оформим заказ.')).toBe(true);
  });

  it('«Хорошо»: один язык целиком → false', () => {
    expect(mixesLanguages('Иә, бұл тауар бар. Тапсырысты рәсімдейік.')).toBe(false);
    expect(mixesLanguages('Да, этот товар есть. Давайте оформим заказ.')).toBe(false);
  });

  it('бренд и общие термины не считаются «другим языком»', () => {
    expect(mixesLanguages('"Домашний Доктор" дүкенінде бар.')).toBe(false);
    expect(mixesLanguages('Тонометр бізде бар.')).toBe(false);
  });
});

describe('deflectsToHuman — переклад ответа на человека (правило 22)', () => {
  it('«Плохо»: отсылка к консультанту/менеджеру вместо ответа → true (ru, kz)', () => {
    expect(deflectsToHuman('Про варикоз вам расскажет консультант.')).toBe(true);
    expect(deflectsToHuman('Варикоз туралы сізге консультант айтып береді.')).toBe(true);
    expect(deflectsToHuman('Спросите у консультанта, он объяснит.')).toBe(true);
    expect(deflectsToHuman('Бұл сұрақты менеджерден сұраңыз.')).toBe(true);
    expect(deflectsToHuman('Об этом вам расскажет специалист.')).toBe(true);
  });

  it('«Хорошо»: бот отвечает сам / реальная передача диалога → false (ru, kz)', () => {
    expect(
      deflectsToHuman(
        'Для поддержки при варикозе есть компрессионный трикотаж — подскажу по классу компрессии и размеру. Что именно нужно?',
      ),
    ).toBe(false);
    expect(deflectsToHuman('Сейчас подключу консультанта, он продолжит с вами.')).toBe(false);
    expect(deflectsToHuman('Қазір консультантты қосам, ол сізбен жалғастырады.')).toBe(false);
    expect(deflectsToHuman('Передаю вас консультанту, он свяжется с вами в ближайшее время.')).toBe(
      false,
    );
    expect(
      deflectsToHuman('Не уверен по этому вопросу — давайте передам вас консультанту, он подскажет.'),
    ).toBe(false);
  });
});

describe('mentionsManagerToClient — стоп-слово «менеджер» в ответе клиенту (правило 22 / раздел 0)', () => {
  it('«Плохо»: слово «менеджер» в любой форме → true', () => {
    expect(mentionsManagerToClient('Передаю вас менеджеру.')).toBe(true);
    expect(mentionsManagerToClient('Спросите у менеджера.')).toBe(true);
    expect(mentionsManagerToClient('Бұл сұрақты менеджерден сұраңыз.')).toBe(true);
  });

  it('«Хорошо»: только «консультант»/«специалист» → false', () => {
    expect(mentionsManagerToClient('Передаю вас консультанту, он продолжит с вами.')).toBe(false);
    expect(mentionsManagerToClient('Сейчас подключу консультанта.')).toBe(false);
    expect(mentionsManagerToClient('Об этом подскажет специалист.')).toBe(false);
  });
});

describe('раздел 6 и 27 — строгие цены из единого прайса (без выдуманных брендов и моделей)', () => {
  it('старый запрет «ЦЕНУ НЕ НАЗЫВАЙ НИКОГДА» и фальшивое «всегда в наличии» удалены', () => {
    const prompt = build({ language: 'ru' });
    expect(prompt).not.toContain('ЦЕНУ НЕ НАЗЫВАЙ НИКОГДА');
    expect(prompt).not.toContain('Точную стоимость подтвердит консультант');
    expect(prompt).not.toContain('ВСЕГДА ЕСТЬ В НАЛИЧИИ');
    expect(prompt).not.toContain('В наличии надежные бренды Omron, B.Well, Little Doctor');
  });

  it('новые правила на месте: check_availability, единый справочник, внешние бренды, фотолампа', () => {
    const prompt = build({ language: 'ru' });
    expect(prompt).toContain('check_availability');
    expect(prompt).toContain('ЕДИНСТВЕННЫЙ источник цен');
    expect(prompt).toContain('9 000');
    expect(prompt).toContain('9 500');
    expect(prompt).toContain('только в аренду');
  });

  it('регресс: §13 передача консультанту и §23 «СПРОШУ И ВЕРНУСЬ» на месте', () => {
    const prompt = build({ language: 'ru' });
    expect(prompt).toContain('ПЕРЕДАЧА КОНСУЛЬТАНТУ');
    expect(prompt).toMatch(/СПРОШУ И ВЕРНУСЬ|«спрошу и вернусь»/i);
  });
});

describe('CORE_PROMPT — XML-директива <language_and_script_lock>', () => {
  it('содержит точный блок <language_and_script_lock priority="CRITICAL"> до динамического контекста', () => {
    for (const language of ['ru', 'kz'] as const) {
      const prompt = build({ language });
      expect(prompt).toContain(LANGUAGE_AND_SCRIPT_LOCK);
      expect(prompt).toContain('<language_and_script_lock priority="CRITICAL">');
      expect(prompt).toContain('</language_and_script_lock>');
      expect(prompt).toContain('(`。`, `，`, `【】`)');
      const lockEnd = prompt.indexOf('</language_and_script_lock>');
      const ctxStart = prompt.indexOf('=== КОНТЕКСТ ТЕКУЩЕГО ДИАЛОГА ===');
      expect(lockEnd).toBeGreaterThan(-1);
      expect(ctxStart).toBeGreaterThan(lockEnd);
    }
  });
});
