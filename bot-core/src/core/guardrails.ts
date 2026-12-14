import type OpenAI from 'openai';
import type { AppConfig } from '../config/env.js';
import type { ChatTurn, Language, ToolInvocation, ToolName } from '../domain/index.js';
import { extractModelTokens, productIdentityMatches } from './productIdentity.js';

export const DEFAULT_KNOWLEDGE_TOP_K = 6;
export const DEFAULT_KNOWLEDGE_COSINE_THRESHOLD = 0.2;

// Цена в тексте: число с валютой, «N тысяч/мың [тенге|теңге]», денежный диапазон «от X до Y тысяч/
// валюта» (диапазон БЕЗ «тыс/мың» и без валюты НЕ флагуется — «от 5 до 10 минут» безопасно),
// «примерно/около/шамамен N». Используется и гейтом цены, и sanitizeMemoryText (прячет цены из
// истории — модель обязана перепроверять цену инструментом на каждом ходу).
const PRICE_RE =
  /от\s*\d[\d\s.,]*\s*до\s*\d[\d\s.,]*\s*(?:тыс\p{L}*|мың)(?:\s*(?:₸|тенге|теңге|тнг|тг\.?|kzt))?|от\s*\d[\d\s.,]*\s*до\s*\d[\d\s.,]*\s*(?:₸|тенге|теңге|тнг|тг\.?|kzt)|\d[\d\s.,]*\s*(?:тыс\p{L}*|мың)(?:\s*(?:₸|тенге|теңге|тнг|тг\.?|kzt))?|\d[\d\s.,]*(?:₸|тенге|теңге|тнг|тг\.?|kzt)|(?:~|примерно|около|шамамен)\s*\d[\d\s.,]*/giu;
const FORBIDDEN_META_RE =
  /(?:(?:в|из|по|согласно)\s+)?(?:баз[аеуы]?\s+знани[йя]|баз[аеуы]?|систем[аеуы]?|предоставленн(?:ых|ые|ой)\s+данн(?:ых|ые)|контекст[еау]?|1С|LightRAG|knowledge_search|check_availability|find_analog|tool_calls?|инструмент(?:а|ов)?|модель)/giu;
const MANAGER_RE = /менеджер\p{L}*/giu;
// Ложная характеристика бизнес-идентичности (инцидент 2026-07-17): модель назвала «Домашний
// Доктор» «онлайн-магазином»/«интернет-магазином» — это НЕ так, магазин ФИЗИЧЕСКИЙ (ул. Ескелді
// би, 281, Талдыкорган, можно прийти лично). Детерминированная замена вырезает ложный эпитет
// «онлайн/интернет/online» перед «магазин/дүкен/сауда», оставляя верное «магазин». Как и MANAGER_RE,
// применяется в sanitizeToolText (общая точка вывода клиенту и фильтрации памяти/истории), поэтому
// ложная характеристика физически не может достичь клиента, даже если модель её сгенерировала.
// Без lookbehind и \b: ASCII \b не работает с кириллицей, lookbehind здесь избыточен (любое
// вхождение ложного эпитета надо заменить).
const ONLINE_STORE_RE =
  /онлайн[-\s]?магазин|интернет[-\s]?магазин|online\s+store|интернет[-\s]?дүкен|онлайн\s+дүкен|онлайн[-\s]?сауда/giu;
const NETWORK_IN_CHAIN_RE =
  /(?:в\s+нашей\s+сети|в\s+сети\s+магазинов|в\s+сети\s+аптек|в\s+сети)\s*(?:[«"]?Домашний\s+Доктор[»"]?)?/giu;
const NETWORK_NOMINATIVE_RE =
  /(?:сеть\s+магазинов|сеть\s+аптек|наша\s+сеть|сеть)\s+[«"]?Домашний\s+Доктор[»"]?/giu;
const GENERIC_NETWORK_RE = /(?:сеть\s+магазинов|сеть\s+аптек)/giu;
// Запрещённые энциклопедически-канцелярские фразы (стиль Википедии/инструкции — задача «ПРОДАВЕЦ, не
// ChatGPT»). Safety-net: модель обязана не генерировать их (промпт), а здесь — детерминированная
// вырезка на выходе клиенту, чтобы фразы гарантированно не утекали. Вырезается сама фраза + хвостовой
// связующий «, что » (для «следует отметить, что …»); пробелы схлопываются ниже в sanitizeClientReply.
const FORBIDDEN_CLERICAL_RE =
  /(?:данное\s+устройство|применяется|используется|рекомендуется|следует\s+отметить|необходимо\s+уточнить|предоставьте\s+информацию|данная\s+категория|согласно\s+информации|позвольте\s+уточнить|является)\s*(?:,\s*что\s+)?/giu;
const MARKDOWN_BULLET_RE = /^\s*(?:[-*•]+|\d+[.)])\s+/gmu;
const MARKDOWN_HEADING_RE = /^\s{0,3}#{1,6}\s*/gmu;
const REFERENCES_TAIL_RE =
  /\n?\s*(?:#{1,6}\s*)?(?:References|Источники|Ссылки)\s*:?\s*[\s\S]*$/iu;
const DOCX_RE = /[\w./\\-]*Домашн\p{L}*\s+Доктор[\w./\\-]*\.docx/giu;

// Список товарных категорий/брендов, при упоминании которых вопрос считается «про товар»
// (asksProduct). Расширен фичей «розничная цена» (2026-07-02) частыми категориями каталога сверх
// исходного набора (ингалятор/тонометр/…) — иначе «есть у вас корсет?» не форсит check_availability
// и не считается вопросом наличия для детерминированной передачи «цены нет» (detectPriceHandoff).
const PRODUCT_RE =
  /ингалятор|небулайзер|тонометр|пульсоксиметр|глюкометр|корсет|бандаж|ортез|ходунк|коляск|кресло-коляск|костыл|трост[ьи]|стельк|товар|модель|бренд|omron|microlife|b\.?\s*well|little doctor|a&d|and|contour|accu-?chek|beurer|compair|ua-?777|m2|m3|r2|bm\s*27/iu;
const AVAILABILITY_QUERY_RE = /налич|есть|бар ма|бар|остат|доступ|купить|заказ|склад/iu;
// Запрос цены (ru + kk: «қанша тұрады», «бағасы», «құны», «теңге»). «сколько стои[тл]/стоя[тл]»
// покрывает ед./мн. число и прошедшее время («сколько стоят», «сколько стоило»); «тг» — с границей
// слова (?<!\p{L})…(?!\p{L}), иначе матчит подстроку в «отгрузка»/«постгарантийный».
const PRICE_QUERY_RE =
  /сколько\s+(?:это\s+)?(?:сто(?:ит|ят|ил[оа]?)|будет\s+стоить)|цен[аеуы]|стоимость|прайс|поч[её]м|₸|тенге|теңге|(?<!\p{L})тг\.?(?!\p{L})|kzt|қанша\s+тұрады|(?<!\p{L})бағас\p{L}*|(?<!\p{L})баға(?!\p{L})|(?<!\p{L})құны/iu;
const TECH_QUERY_RE =
  /характерист|точност|памят|манжет|функц|режим|компрессор|отлича|сравн|гарант|измер|автомат|полуавтомат|afib|адаптер/iu;
const CONTACT_QUERY_RE =
  /адрес|телефон|номер|whats?app|ватсап|график|режим\s+работ|работаете|до\s+скольки|где\s+(?:вы|ваш\p{L}*|наход\p{L}*|аптек\p{L}*|магазин\p{L}*)|как\s+найти|связаться|филиал|(?:аптек|магазин)\p{L}*\s+(?:где|наход|адрес|как\s+найти)|находитесь|улиц[аы]|мекенжай|жұмыс/iu;
const COMPANY_QUERY_RE =
  /расскаж|компани|о\s+вас|кто\s+вы|домашний\s+доктор|магазин|сеть|центр|сервис|доставка|обмен|гаранти|ассортимент|преимуществ|плюс[ыа]?|чем\s+(?:вы\s+)?лучше|в\s+ч[её]м\s+(?:ваше\s+)?(?:преимуществ|разниц|отличи|плюс)|почему\s+(?:вы|у\s+вас|выбрать)|отличаетесь|отличие/iu;
// Информационный/образовательный вопрос о ТОВАРЕ (ru+kk): «что такое X», «для чего», «зачем»,
// «как работает/пользоваться», «чем отличаются», «расскажи/объясни», kk «деген не / не үшін /
// қалай / қандай». В паре с упоминанием товара (asksProduct) делает вопрос knowledge-вопросом:
// бот ОБЯЗАН ответить САМ фактами из базы знаний, поэтому форсим knowledge_search и не глушим
// общий ответ grounding-фолбэком «передам консультанту» (ложная эскалация простых вопросов).
const INFO_QUERY_RE =
  /что\s+так|что\s+это|что\s+за|для\s+чего|зачем|чем\s+отлич|как\s+(?:работа|пользова|использова|применя|выбрать|подобрать|устроен|отлич)|какие\s+бывают|расскаж|объясн|подробнее|деген\s+не|не\s+деген|не\s+үшін|қалай|қандай/iu;
// Ассортиментный/подборный вопрос: «какие/какой … (есть/бывают)», «что за/что есть/что из/что у
// вас», «посоветуй(те)», «ассортимент». Это НЕ запрос наличия КОНКРЕТНОЙ модели, а просьба
// рассказать о видах / помочь выбрать — бот отвечает САМ (CLAUDE.md §12/§22), без форс-проверки 1С
// и без передачи. Голое «есть» в таком вопросе («какие ингаляторы есть?») НЕ должно трактоваться
// как запрос наличия. Если назван конкретный бренд/модель — это уже не ассортимент (см.
// containsBrandOrModel в classifyIntent), и наличие проверяется 1С как раньше.
const ASSORTMENT_QUERY_RE =
  /как(?:ие|ой|ая|их)\s|что\s+(?:за|есть|из|у\s+вас)|посоветуй|посоветуйте|порекомендуй|ассортимент/iu;
const GIBBERISH_RE = /^[a-z\s]{8,}$/i;

const KNOWN_BRAND_MODEL_RE =
  /\b(?:Omron|Microlife|B\.?\s*Well|Little\s+Doctor|A&D|Contour|Accu-?Chek|Beurer|CompAir|UA-?777|M2|M3|R2|BM\s*27|BP\s*B3\s*AFIB|WN-?115|LD-?207U|MD300)\b/giu;
const TECH_CLAIM_RE =
  /точност|памят|манжет|функц|режим|компрессор|гарант|измерен|автомат|полуавтомат|afib|адаптер|характерист|отлича/iu;
const POSITIVE_AVAILABILITY_RE = /(?:есть|в наличии|доступен|доступна|доступно|имеется|бар)/iu;
const NEGATIVE_AVAILABILITY_RE = /(?:нет в наличии|нет|отсутствует|жоқ|не доступен|не доступна)/iu;
// ЯВНАЯ стоковая фраза (в отличие от бытового «есть»/«нет»): используется, когда вопрос НЕ про
// наличие напрямую (ответ-подбор) — только такие фразы считаем заявлением о наличии, требующим 1С.
// Так бытовое «есть разные виды/модели» или «нет жёсткой фиксации» в ответе-подборе не глушится
// ложно в фолбэк (CLAUDE.md §12/§22), а реальная выдумка «в наличии/нет в наличии» — ловится.
const STRICT_STOCK_CLAIM_RE =
  /(?:в\s+наличии|доступ(?:ен|на|но)|имеется|на\s+складе|нет\s+в\s+наличии|отсутствует|жоқ|қолда\s+бар)/iu;
// «в наличии» — подстрока и позитивного «есть в наличии», и негативного «нет … в наличии».
// Снимаем негатив перед поиском позитива, чтобы каноничное «Сейчас нет в наличии» не считалось
// позитивным утверждением (иначе гейт глушил бы верный ответ «нет» в фолбэк).
// Границы слова «нет» — через Unicode-lookaround: ASCII `\b` не видит кириллицу (см. unicodeWordRe).
const NEGATED_IN_STOCK_RE = /(?<![\p{L}])нет(?![\p{L}])[^.!?]{0,40}?в\s+наличии/giu;
const COMPANY_FACT_RE = /(?:центр|сеть|магазин|сервис|доставка|обмен|гарантия|ассортимент|подбор|работаем|лет|компания)/iu;
// Триггер выходного гейта контактов: «ответ что-то утверждает про контакты/адрес». Включает
// «филиал/аптека/проспект/мкр/пер» — иначе галлюцинация «два филиала: Шевченко 114 и Биржан 395»
// (нет «ул.», телефона, времени) вообще не запускала проверку (инцидент 2026-07-17, Талдыкорган).
const CONTACT_CLAIM_RE =
  /(?:\+?\d[\d\s()-]{6,}\d|ул\.?|улица|Ескелді|Ескелди|WhatsApp|ватсап|филиал|аптек|проспект|\bмкр\b|\bпер\.?\b|\b\d{1,2}:\d{2}\b)/iu;

// === Раздел 26: медизделия НЕ рекомендуются как «подарок врачу» ===
// Стемы медприборов (общие для детектора в ответе и проверки исключения в запросе). Из
// CATEGORY_LEXICON в productIdentity.ts. Казахские названия — те же заимствования (тонометр/
// глюкометр/ингалятор), поэтому покрываются русскими стемами.
const MEDICAL_DEVICE_STEMS =
  'тонометр|ингалятор|небулайзер|небулиз|пульсоксиметр|оксиметр|глюкометр|термометр|градусник';
// Запрос о подарке/сувенире для медработника (ru + kk): «подар|сувенир|на память|что подарить|
// подарить врачу/медику/медсестре/коллеге», kk «сыйлық|сыйлы|дәрігерге|медбикеге|медикке|әріптес».
// Срабатывает в запросе клиента (см. recommendsDeviceAsGift), не в ответе бота.
const GIFT_CONTEXT_RE =
  /подар|сувенир|на\s+память|что\s+подарить|дарить\s+(?:врачу|медику|медсестре|коллеге)|в(?:\s+качестве)?\s+подарка|сыйлық|сыйлы|дәрігерге|медбикеге|медикке|әріптеске/iu;
// Медицинский прибор в ответе бота.
const MEDICAL_DEVICE_RE = new RegExp(`(?:${MEDICAL_DEVICE_STEMS})`, 'iu');
// ИСКЛЮЧЕНИЕ: клиент САМ прямо просит прибор именно в подарок («можно ли подарить тонометр?»,
// «ингалятор в подарок подойдёт?», «тонометр в подарок»). Если в запросе рядом есть и прибор, и
// подарок — нарушение не фиксируем (осознанный выбор клиента, см. §26 исключение).
const EXPLICIT_DEVICE_GIFT_RE = new RegExp(
  `(?:${MEDICAL_DEVICE_STEMS})(?:[\\s\\p{L}]{0,30}?(?:подар|сувенир|сыйлық|сыйлы))|(?:подар|сувенир|сыйлық|сыйлы)(?:[\\s\\p{L}]{0,30}?(?:${MEDICAL_DEVICE_STEMS}))`,
  'iu',
);

// === Раздел 26 (доп): запрет аудиторного слова «медики/медиков» и выдуманных позиций подарков ===
// Бот НИКОГДА не называет аудиторию подарков словом «медики» — только «врачей и медицинских
// работников». Слово «медики» звучит сужающе («только медикам, не врачам») и некорректно. Также
// бот не выдумывает позиции подарков, которых нет в ассортименте («значки», «магниты») — есть
// только броши/браслеты/кулоны, термокружки, ручки, блокноты, футболки, носки, брелоки.
// Детерминированная замена в sanitizeClientReply/sanitizeToolText (поверх промпт-инструкции,
// т.к. Gemini на промпт-запрет опираться нельзя — см. инцидент «для медиков» 2026-08-04).

// Матчит слово «медик» в любой форме (медик/медики/медиков/медику/медикам…). Unicode-граница
// слова, чтобы не задеть «медицинских», «медработник», «медбрат» и т.п. Глобальный для замены.
const GIFT_AUDIENCE_MEDIK_RE = /(?<![\p{L}])(?:медик)(ам|ов|и|у|а|ом|ах|ами|е)?(?![\p{L}])/giu;
// «значки»/«значок»/«магниты»/«магнит» как выдуманная подарочная позиция. Не «брошь» — у них
// разные основы, ложных срабатываний нет.
const GIFT_FAKE_ITEM_RE = /(?<![\p{L}])(?:значки|значок|значках|значкам|магниты|магнит|магнитах|магнитам)(?![\p{L}])/giu;

/**
 * Раздел 26 (доп): заменить сужающее аудиторное слово «медик(и/ов/ам…)» на корректное
 * «врачей и медицинских работников» с грамматическим согласованием падежа. «Медикам» (дат.)
 * → «врачам и медицинским работникам», «медиков» (род.) → «врачей и медицинских работников» и т.д.
 * Вне gift-контекста функция НЕ применяется (вызывающий код проверяет GIFT_CONTEXT_RE в запросе),
 * чтобы не трогать, например, медицинские тексты где «медики» уместно.
 */
const GIFT_AUDIENCE_FORMS = new Map<string, string>([
  // именительный (медики)
  ['медики', 'врачи и медицинские работники'],
  // родительный/винительный (медиков)
  ['медиков', 'врачей и медицинских работников'],
  // дательный (медикам)
  ['медикам', 'врачам и медицинским работникам'],
  // творительный (медиками)
  ['медиками', 'врачами и медицинскими работниками'],
  // предложный (медиках)
  ['медиках', 'врачах и медицинских работниках'],
  // единственное число
  ['медик', 'врач или медицинский работник'],
  ['медика', 'врача или медицинского работника'],
  ['медику', 'врачу или медицинскому работнику'],
  ['медиком', 'врачом или медицинским работником'],
  ['медике', 'враче или медицинском работнике'],
]);

/**
 * Раздел 26 (доп): детектор аудиторного слова «медики» или выдуманной подарочной позиции
 * («значки»/«магниты») в ответе бота. Используется для условного применения замены только в
 * gift-контексте (см. applyGiftAudienceRewrite).
 */
export function containsGiftAudienceViolation(text: string | null | undefined): boolean {
  const t = text ?? '';
  return GIFT_AUDIENCE_MEDIK_RE.test(t) || GIFT_FAKE_ITEM_RE.test(t);
}

/**
 * Раздел 26 (доп): детерминированная замена. «Медик(и/ов/…)» → форма из GIFT_AUDIENCE_FORMS
 * (фолбэк — канон «врачей и медицинских работников», регистр первой буквы сохраняется). Выдуманные
 * позиции «значки»/«магниты» → «броши» (ближайшая реальная категория украшений). Сбрасывает
 * lastIndex глобальных regex (иначе .test() между вызовами гонится).
 */
export function applyGiftAudienceRewrite(text: string): string {
  GIFT_AUDIENCE_MEDIK_RE.lastIndex = 0;
  GIFT_FAKE_ITEM_RE.lastIndex = 0;
  const reworded = text.replace(GIFT_AUDIENCE_MEDIK_RE, (match) => {
    const lower = match.toLowerCase();
    const replacement = GIFT_AUDIENCE_FORMS.get(lower) ?? 'врачей и медицинских работников';
    return match.charAt(0) === match.charAt(0).toUpperCase()
      ? replacement.charAt(0).toUpperCase() + replacement.slice(1)
      : replacement;
  });
  return reworded.replace(GIFT_FAKE_ITEM_RE, (match) =>
    match.charAt(0) === match.charAt(0).toUpperCase() ? 'Броши' : 'броши',
  );
}

const EMPTY_RAG_RE =
  /^\s*(?:\[?no[-\s]?context\]?|sorry,\s*i['’]m\s+not\s+able|i\s+am\s+not\s+able|no\s+context|контекст\s+не\s+найден|нет\s+контекста)/iu;

// === Раздел 25: запрет возрастной лексики «подросток»/«несовершеннолетний»/«тинейджер» ===
// Бот НИКОГДА не называет человека младше 18 этими словами — только оборотом «до 18 лет».
// Правило держится на КОДЕ, не только на промпте: детектор + согласованная замена применяются
// на каждом пути вывода клиенту (sanitizeClientReply) и на тексте из retrieval/1С/памяти
// (sanitizeToolText/sanitizeMemoryText). Основы (стемы), регистронезависимо, любая форма.
// Граница слова — Unicode-aware: ASCII `\b` не видит кириллицу (см. unicodeWordRe в prompt.ts).
const UNDERAGE_STEMS = 'подрост|несовершеннолет|тинейджер';
// Детектор — НЕ глобальный (иначе .test() зависит от lastIndex между вызовами).
const UNDERAGE_DETECT_RE = new RegExp(`(?<![\\p{L}])(?:${UNDERAGE_STEMS})\\p{L}*`, 'iu');
// Для замены — глобальный, матчит слово целиком (стем + любое окончание).
const UNDERAGE_WORD_RE = new RegExp(`(?<![\\p{L}])(?:${UNDERAGE_STEMS})\\p{L}*`, 'giu');

// Карта форм → грамматически согласованная замена. Канон — «до 18 лет». Существительные
// подросток/тинейджер (м. р.) и адъективное несовершеннолетний склоняем через «человек»/«люди»
// в нужном падеже/числе. Формы вне карты (прилагательное «подростковый» и пр.) → канон «до 18
// лет» (инвариант важнее идеальной грамматики; естественность даёт LLM-переформулировка в
// agent.ts, эта подстановка — страховочный фолбэк, гарантирующий, что основа не утечёт клиенту).
const UNDERAGE_FORMS = new Map<string, string>([
  // подросток (м. р.)
  ['подросток', 'человек до 18 лет'],
  ['подростка', 'человека до 18 лет'],
  ['подростку', 'человеку до 18 лет'],
  ['подростком', 'человеком до 18 лет'],
  ['подростке', 'человеке до 18 лет'],
  ['подростки', 'люди до 18 лет'],
  ['подростков', 'людей до 18 лет'],
  ['подросткам', 'людям до 18 лет'],
  ['подростками', 'людьми до 18 лет'],
  ['подростках', 'людях до 18 лет'],
  // тинейджер (м. р.)
  ['тинейджер', 'человек до 18 лет'],
  ['тинейджера', 'человека до 18 лет'],
  ['тинейджеру', 'человеку до 18 лет'],
  ['тинейджером', 'человеком до 18 лет'],
  ['тинейджере', 'человеке до 18 лет'],
  ['тинейджеры', 'люди до 18 лет'],
  ['тинейджеров', 'людей до 18 лет'],
  ['тинейджерам', 'людям до 18 лет'],
  ['тинейджерами', 'людьми до 18 лет'],
  ['тинейджерах', 'людях до 18 лет'],
  // несовершеннолетний (адъективное склонение, м./ж./мн.)
  ['несовершеннолетний', 'человек до 18 лет'],
  ['несовершеннолетнего', 'человека до 18 лет'],
  ['несовершеннолетнему', 'человеку до 18 лет'],
  ['несовершеннолетним', 'людям до 18 лет'],
  ['несовершеннолетнем', 'человеке до 18 лет'],
  ['несовершеннолетняя', 'человек до 18 лет'],
  ['несовершеннолетней', 'человеку до 18 лет'],
  ['несовершеннолетнюю', 'человека до 18 лет'],
  ['несовершеннолетние', 'люди до 18 лет'],
  ['несовершеннолетних', 'людей до 18 лет'],
  ['несовершеннолетними', 'людьми до 18 лет'],
]);

const DEFAULT_CONTACTS = {
  address: 'ул. Ескелді би, 281',
  hours: 'ежедневно с 9:00 до 19:00',
  phone: '8 728 223 33 85',
  whatsapp: '+7 708 4272 414',
};

export interface FactIntent {
  requiresKnowledge: boolean;
  requiresAvailability: boolean;
  requiresContacts: boolean;
  asksProduct: boolean;
  asksPrice: boolean;
  asksAvailability: boolean;
  asksTechnical: boolean;
  asksCompany: boolean;
  /** Информационный/образовательный вопрос о товаре («что такое X», «для чего», «как работает»). */
  asksProductInfo: boolean;
  /**
   * Любой информационный/образовательный/общий вопрос («что такое X», «для чего», «чем отличается
   * A от B», «как работает», «расскажи/объясни») — даже если конкретный товар в тексте не назван
   * (например «что такое бандаж», «чем бандаж отличается от корсета»). Бот ОБЯЗАН отвечать на такие
   * вопросы САМ (CLAUDE.md §22): неуверенность/«нет дословно в базе» НЕ повод для передачи. Шире
   * asksProductInfo (тот требует совпадения PRODUCT_RE, а оно не покрывает все категории).
   */
  asksGeneralInfo: boolean;
  likelyGibberish: boolean;
  /**
   * Продолжение подбора товара по истории (см. continuesProductSelection): текущее сообщение само
   * по себе может не содержать товарного слова/тех-ключевика (короткий ответ на уточняющий вопрос,
   * опечатка), но диалог уже ведёт к совету по товару — форсим knowledge_search превентивно.
   */
  continuesSelection: boolean;
}

export interface GroundingEvidence {
  kbChunks: string[];
  availabilityResults: AvailabilityEvidence[];
  analogResults: AnalogEvidence[];
  /** Диапазоны розничных цен по категории из check_availability (categoryPriceRange). */
  priceRanges: PriceRangeEvidence[];
  contactsSource: string | null;
  knowledgeQueried: boolean;
  knowledgeEmpty: boolean;
  availabilityChecked: boolean;
  availabilityFoundFalse: boolean;
}

export interface PriceRangeEvidence {
  min: number;
  max: number;
  count: number;
}

export interface AvailabilityEvidence {
  productRef: string;
  name: string;
  category?: string;
  brand?: string;
  available: boolean;
  qty: number;
  price?: number;
}

export interface AnalogEvidence {
  productRef: string;
  name: string;
  available: boolean;
  price?: number;
}

/** Сколько последних ходов истории смотрим для определения продолжения подбора товара. */
const PRODUCT_CONTEXT_LOOKBACK = 6;

/**
 * Продолжение подбора товара по ИСТОРИИ, а не по ключевым словам текущего сообщения. Инцидент
 * 2026-07-02 (миграция на Vertex/Gemini): classifyIntent разбирает только текущее сообщение, и
 * короткий ответ клиента на уточняющий вопрос бота («Ребенку 2 года», «Тип изделия») или опечатка
 * в товарном слове («ингплятор» вместо «ингалятор») не матчят ни один regex → requiresKnowledge
 * остаётся false → tool_choice='auto' → модель вправе ответить «по своим знаниям» без
 * knowledge_search → ответ ловится выходным гейтом ungrounded_technical_claim → клиенту вместо
 * совета уходит safeFallback («Давайте уточню…»), иногда несколько раз подряд. Фикс провайдеро-
 * независим: раз модель ПРОДОЛЖАЕТ вести клиента к совету по товару (последний ход ассистента —
 * открытый уточняющий вопрос) и товар уже фигурировал в разговоре — форсим knowledge_search
 * заранее, не полагаясь на то, что текущая реплика клиента сама по себе содержит нужные слова.
 * Узкий триггер (а не «весь диалог про товар — всегда форсить»): требует ОБА условия — иначе
 * несвязанные уточнения (город доставки, оплата) тоже форсили бы лишний вызов.
 */
export function continuesProductSelection(
  history: readonly ChatTurn[] | undefined,
  lookback: number = PRODUCT_CONTEXT_LOOKBACK,
): boolean {
  if (!history || history.length === 0) return false;
  const recent = history.slice(-lookback);
  const lastAssistant = [...recent].reverse().find((turn) => turn.role === 'assistant');
  if (!lastAssistant) return false;
  // Открытый уточняющий вопрос ассистента, не закрытый черновик-ответ (тот вопросом не кончается).
  if (!/\?\s*$/u.test(lastAssistant.content.trim())) return false;
  return recent.some((turn) => PRODUCT_RE.test(turn.content));
}

/**
 * Сообщение — ЧИСТОЕ приветствие (вся реплика = приветствие, без товара/вопроса). Анкерим начало и
 * конец, чтобы «Здравствуйте, есть корсет?» сюда НЕ попало (там есть суть). Нужен, чтобы на голом
 * «Здравствуйте» НЕ форсить продолжение подбора товара по истории (continuesProductSelection): иначе
 * после возврата к брошенной теме бот «воскрешает» её прямо на приветствие (инцидент 2026-07-07:
 * «Здравствуйте» → «Да. К какому глюкометру нужны тест-полоски?»). Дополняет окно сессии
 * (core/sessionWindow.ts): сессия отсекает историю по паузе ≥24ч, а этот гейт снимает форс-продолжение
 * на приветствии при ЛЮБОЙ паузе.
 */
const GREETING_ONLY_RE =
  /^(?:привет\p{L}*|здравствуй\p{L}*|здрас\p{L}*|добр(?:ый|ое|ого|ой)\s+(?:день|дня|утро|утра|вечер|вечера|ночь|ночи|времени(?:\s+суток)?)|салам\p{L}*|сәлем\p{L}*|сәлеметсіз\s*бе|қайырлы\s+\p{L}+|ассал\p{L}*|assalam\p{L}*|hi|hello)[\s!.,)]*$/iu;

export function isGreetingOnly(text: string): boolean {
  return GREETING_ONLY_RE.test(text.trim());
}

/**
 * @param history Краткосрочная история диалога (AgentRunInput.history) — опциональна для обратной
 *   совместимости мест, где интент нужен вне контекста агента (delivery.ts, priceHandoff.ts).
 *   Без истории поведение НЕ меняется (см. continuesProductSelection).
 */
export function classifyIntent(text: string, history?: readonly ChatTurn[]): FactIntent {
  const trimmed = text.trim();
  const asksPrice = PRICE_QUERY_RE.test(trimmed);
  const asksProduct = PRODUCT_RE.test(trimmed);
  // Ассортиментный/подборный вопрос БЕЗ конкретной модели («какие ингаляторы есть?», «посоветуй
  // тонометр») → информационный: бот отвечает сам, наличие 1С не форсим, в передачу не уводим.
  // Конкретная модель в тексте (containsBrandOrModel) снимает признак — наличие проверяет 1С.
  const isAssortmentInfo = ASSORTMENT_QUERY_RE.test(trimmed) && !containsBrandOrModel(trimmed);
  // «есть» в ассортиментном вопросе НЕ считаем запросом наличия (иначе «какие X есть?» → форс-1С →
  // ложная передача). Явный запрос цены (asksPrice) ассортимент НЕ снимает — цена всегда из 1С.
  const asksAvailability = AVAILABILITY_QUERY_RE.test(trimmed) && asksProduct && !isAssortmentInfo;
  const asksTechnical = TECH_QUERY_RE.test(trimmed) && asksProduct;
  const requiresContacts = CONTACT_QUERY_RE.test(trimmed);
  const asksCompany = COMPANY_QUERY_RE.test(trimmed) && !requiresContacts;
  // Информационный вопрос о товаре («что такое небулайзер», «для чего пульсоксиметр») — НЕ запрос
  // наличия/цены. Бот обязан ответить сам из базы знаний: помечаем как knowledge-вопрос, чтобы
  // (1) форсить knowledge_search и (2) не ловить общий ответ в availability-grounding (см.
  // containsAvailabilityClaim). Это устраняет ложную передачу простых вопросов консультанту.
  const asksProductInfo = (INFO_QUERY_RE.test(trimmed) || isAssortmentInfo) && asksProduct;
  // Информационный/образовательный/общий вопрос БЕЗ привязки к PRODUCT_RE: «что такое бандаж»,
  // «чем бандаж отличается от корсета», «для чего нужна трость». Бот отвечает сам по смыслу.
  // Ассортиментный вопрос («какие … есть», «посоветуй …») сюда же — бот ведёт его сам.
  const asksGeneralInfo = INFO_QUERY_RE.test(trimmed) || isAssortmentInfo;
  const likelyGibberish =
    GIBBERISH_RE.test(trimmed) && !PRODUCT_RE.test(trimmed) && !CONTACT_QUERY_RE.test(trimmed);
  // Голое приветствие НЕ продолжает подбор товара, даже если история о товаре: иначе бот форсит
  // knowledge_search и «воскрешает» брошенную тему на «Здравствуйте» (инцидент 2026-07-07). Короткий
  // ответ на уточняющий вопрос («Ребёнку 2 года») приветствием НЕ является → продолжение сохраняется.
  const continuesSelection = continuesProductSelection(history) && !isGreetingOnly(trimmed);

  return {
    // requiresContacts сюда НЕ входит: контакты — не из базы знаний, а из конфига (инжекция
    // contactEvidenceMessage / детерминированный ответ core/contacts.ts), и evidence.contactsSource
    // заполняется из конфига всегда. Форс knowledge_search для контактных вопросов был семантической
    // ошибкой (адреса в LightRAG нет) — обнажилась, когда CONTACT_QUERY_RE расширили на «филиал».
    requiresKnowledge:
      asksTechnical ||
      asksCompany ||
      asksProductInfo ||
      likelyGibberish ||
      continuesSelection,
    requiresAvailability: asksPrice || asksAvailability,
    requiresContacts,
    asksProduct,
    asksPrice,
    asksAvailability,
    asksTechnical,
    asksCompany,
    asksProductInfo,
    asksGeneralInfo,
    likelyGibberish,
    continuesSelection,
  };
}

export function nextForcedToolChoice(
  intent: FactIntent,
  invocations: readonly ToolInvocation[],
  toolsByName: ReadonlyMap<string, unknown>,
  isLast: boolean,
): OpenAI.ChatCompletionToolChoiceOption {
  if (isLast) return 'none';
  return 'auto';
}

export interface BusinessContacts {
  address: string;
  hours: string;
  phone: string;
  whatsapp: string;
}

/**
 * ЕДИНЫЙ ИСТОЧНИК ПРАВДЫ о контактах «Домашний Доктор»: поля из конфига (env BUSINESS_*) с
 * фолбэком на DEFAULT_CONTACTS. Используется и grounding-гейтом (verifiedContactsSource), и
 * детерминированным ответом по адресам/филиалам (core/contacts.ts) — чтобы оба пути отвечали
 * одним и тем же набором данных и не разошлись.
 */
export function getContacts(config?: Partial<AppConfig>): BusinessContacts {
  const business = config?.business;
  return {
    address: business?.address?.trim() || DEFAULT_CONTACTS.address,
    hours: business?.hours?.trim() || DEFAULT_CONTACTS.hours,
    phone: business?.phone?.trim() || DEFAULT_CONTACTS.phone,
    whatsapp: business?.whatsapp?.trim() || DEFAULT_CONTACTS.whatsapp,
  };
}

export function verifiedContactsSource(config?: Partial<AppConfig>): string {
  const contacts = getContacts(config);
  return [
    `Адрес: ${contacts.address}.`,
    `График: ${contacts.hours}.`,
    `Телефон: ${contacts.phone}. WhatsApp: ${contacts.whatsapp}.`,
  ].join(' ');
}

export function contactEvidenceMessage(config?: Partial<AppConfig>): string {
  return (
    'Верифицированный источник контактов текущего хода. Используй только если клиент спрашивает контакты; ' +
    'не добавляй другие контактные данные:\n' +
    verifiedContactsSource(config)
  );
}

export function collectGroundingEvidence(
  invocations: readonly ToolInvocation[],
  config?: Partial<AppConfig>,
): GroundingEvidence {
  const evidence: GroundingEvidence = {
    kbChunks: [],
    availabilityResults: [],
    analogResults: [],
    priceRanges: [],
    contactsSource: verifiedContactsSource(config),
    knowledgeQueried: false,
    knowledgeEmpty: false,
    availabilityChecked: false,
    availabilityFoundFalse: false,
  };

  for (const invocation of invocations) {
    if (invocation.error) continue;
    const result = asRecord(invocation.result);

    if (invocation.name === 'knowledge_search') {
      evidence.knowledgeQueried = true;
      const answer = stringField(result, 'answer');
      if (isEmptyRetrievalText(answer) || result?.['found'] === false) {
        evidence.knowledgeEmpty = true;
      }
      const chunks = arrayOfStrings(result?.['kbChunks']);
      evidence.kbChunks.push(...chunks.filter((chunk) => !isEmptyRetrievalText(chunk)));
      if (chunks.length === 0 && answer && !isEmptyRetrievalText(answer)) {
        evidence.kbChunks.push(answer);
      }
    }

    if (invocation.name === 'check_availability') {
      evidence.availabilityChecked = true;
      if (result?.['found'] === false) {
        evidence.availabilityFoundFalse = true;
      }
      const items = Array.isArray(result?.['items']) ? result['items'] : [];
      for (const item of items) {
        const row = asRecord(item);
        if (!row) continue;
        const name = stringField(row, 'name');
        const productRef = stringField(row, 'productRef');
        const qty = numberField(row, 'qty') ?? 0;
        const available = row['available'] === true && qty > 0;
        const price = available ? (numberField(row, 'price') ?? undefined) : undefined;
        if (!name || !productRef) continue;
        evidence.availabilityResults.push({
          productRef,
          name,
          category: stringField(row, 'category') ?? undefined,
          brand: stringField(row, 'brand') ?? undefined,
          available,
          qty,
          ...(price !== undefined ? { price } : {}),
        });
      }
      if (items.length === 0 && result?.['found'] === true) {
        const name = stringField(result, 'name');
        if (name) {
          const price = numberField(result, 'price') ?? undefined;
          evidence.availabilityResults.push({
            productRef: stringField(result, 'productRef') ?? name,
            name,
            available: true,
            qty: 1,
            ...(price !== undefined ? { price } : {}),
          });
        }
      }
      // Живая форма результата (tools.ts): confident-товар в поле product + disposition,
      // розничная цена — retailPrice; категорийный диапазон — categoryPriceRange.
      const product = asRecord(result?.['product']);
      if (product) {
        const name = stringField(product, 'name');
        const productRef = stringField(product, 'productRef');
        if (name && productRef) {
          const disposition = stringField(result, 'disposition');
          const available = disposition === 'in_stock';
          const price = available ? (numberField(result, 'retailPrice') ?? undefined) : undefined;
          evidence.availabilityResults.push({
            productRef,
            name,
            available,
            qty: available ? 1 : 0,
            ...(price !== undefined ? { price } : {}),
          });
        }
      }
      const range = asRecord(result?.['categoryPriceRange']);
      if (range) {
        const min = numberField(range, 'min');
        const max = numberField(range, 'max');
        const count = numberField(range, 'count');
        if (min !== null && max !== null && count !== null && count > 0) {
          evidence.priceRanges.push({ min, max, count });
        }
      }
    }

    if (invocation.name === 'find_analog') {
      const analogs = Array.isArray(result?.['analogs']) ? result['analogs'] : [];
      for (const analog of analogs) {
        const row = asRecord(analog);
        if (!row) continue;
        const name = stringField(row, 'name');
        const productRef = stringField(row, 'productRef');
        if (!name || !productRef) continue;
        evidence.analogResults.push({
          productRef,
          name,
          available: row['available'] === true,
          ...(numberField(row, 'price') !== null ? { price: numberField(row, 'price')! } : {}),
        });
      }
    }
  }

  evidence.kbChunks = uniqueStrings(evidence.kbChunks.map((item) => sanitizeToolText(item)));
  return evidence;
}

export function groundingGate(input: {
  draft: string;
  intent: FactIntent;
  invocations: readonly ToolInvocation[];
  config?: Partial<AppConfig>;
  language: Language;
  query?: string;
}): { reply: string; fallback: boolean; reason?: string; evidence: GroundingEvidence } {
  const evidence = collectGroundingEvidence(input.invocations, input.config);
  const reply = sanitizeClientReply(input.draft, input.language);
  if (reply.length === 0) {
    return fail('empty_reply', input.language, evidence);
  }
  return { reply, fallback: false, evidence };
}

/**
 * Детерминированный фолбэк грунт-гейта = «черновик подавлен (выдумка/пусто)»: бот НЕ передаёт
 * консультанта (передача — только 2 случая раздела 13: клиент сам просит / покупка-оформление) и
 * НЕ выдумывает конкретику. Вместо ложного «передаю вас консультанту» — честный короткий вопрос на
 * уточнение, чтобы ответить самому. Содержит «уточн»/«нақтыла» и без цены — поэтому проходит
 * isSafeFallback (гейт не зацикливается на самом себе).
 */
export function safeFallback(language: Language): string {
  if (language === 'kz') {
    return 'Нақтылап алайық — қандай модель керек?';
  }
  return 'Уточните: тип или модель?';
}

export function sanitizeClientReply(text: string | null | undefined, language: Language = 'ru'): string {
  if (!text || text.trim().length === 0) return '';

  const normalized = enforceKazakhOnlyGreeting(text);
  const hasMultipleLines = normalized.includes('\n');
  const priceMatches = normalized.match(PRICE_RE) ?? [];
  const isListOrMultiPrice = hasMultipleLines || priceMatches.length > 1;

  if (isListOrMultiPrice) {
    const sanitized = sanitizeToolText(normalized)
      .replace(REFERENCES_TAIL_RE, '')
      .replace(DOCX_RE, '')
      .replace(MARKDOWN_HEADING_RE, '')
      .replace(/\*\*(.*?)\*\*/gu, '$1')
      .replace(/__(.*?)__/gu, '$1')
      .replace(/`([^`]+)`/gu, '$1')
      .replace(FORBIDDEN_CLERICAL_RE, '')
      .split('\n')
      .map((line) => line.replace(/^[ \t]*[-*•][ \t]+/gu, '').trim())
      .filter((line) => line.length > 0)
      .join('\n')
      .trim();
    return limitSentences(sanitized, 30, language);
  }

  const sanitized = sanitizeToolText(normalized)
    .replace(REFERENCES_TAIL_RE, '')
    .replace(DOCX_RE, '')
    .replace(MARKDOWN_HEADING_RE, '')
    .replace(MARKDOWN_BULLET_RE, '')
    .replace(/\*\*(.*?)\*\*/gu, '$1')
    .replace(/__(.*?)__/gu, '$1')
    .replace(/`([^`]+)`/gu, '$1')
    .replace(FORBIDDEN_CLERICAL_RE, '')
    .replace(/[ \t]*\n[ \t]*/gu, ' ')
    .replace(/\s{2,}/gu, ' ')
    .trim();
  return limitSentences(sanitized, 5, language);
}

export function sanitizeToolText(text: string): string {
  return applyGiftAudienceRewrite(
    replaceUnderageTerms(
      text
        .replace(REFERENCES_TAIL_RE, '')
        .replace(DOCX_RE, '')
        .replace(FORBIDDEN_META_RE, '')
        .replace(MANAGER_RE, 'консультант')
        // Ложная характеристика «онлайн/интернет-магазин» → «магазин» (магазин физический; см. ONLINE_STORE_RE).
        .replace(ONLINE_STORE_RE, 'магазин')
        .replace(NETWORK_IN_CHAIN_RE, 'в аптеке «Домашний Доктор»')
        .replace(NETWORK_NOMINATIVE_RE, 'аптека «Домашний Доктор»')
        .replace(GENERIC_NETWORK_RE, 'аптека'),
    ),
  )
    .replace(/\s{2,}/gu, ' ')
    .trim();
}

/**
 * Раздел 25: есть ли в тексте запрещённая возрастная лексика (любая форма основ
 * подрост…/несовершеннолет…/тинейджер…). Регистронезависимо, Unicode-граница слова. Детектор
 * запускает переформулировку ответа (agent.ts) и проверяет инвариант на выходе клиенту
 * (orchestrator.ts): финальный текст НЕ должен содержать ни одной запрещённой основы.
 */
export function containsUnderageTerm(text: string | null | undefined): boolean {
  return UNDERAGE_DETECT_RE.test(text ?? '');
}

/**
 * Раздел 25: детерминированная согласованная замена возрастной лексики на оборот «до 18 лет»
 * (страховочный фолбэк, гарантирующий инвариант). Падеж/число берём из карты форм, регистр
 * первой буквы сохраняем; формы вне карты → канон «до 18 лет». Грамматически естественную
 * переформулировку обеспечивает LLM (agent.ts) — здесь гарантия, что основа не утечёт клиенту,
 * даже если переформулировка недоступна/не помогла.
 */
export function replaceUnderageTerms(text: string): string {
  return text.replace(UNDERAGE_WORD_RE, (match) => {
    const replacement = UNDERAGE_FORMS.get(match.toLowerCase()) ?? 'до 18 лет';
    return startsUppercase(match) ? capitalizeFirst(replacement) : replacement;
  });
}

// Строгий запрет на альтернативные казахские приветствия: в казахском диалоге допустимо ТОЛЬКО
// «Қайырлы күн». Запрещены «Сәлеметсіз бе», «Сәлем», «Қайырлы таң/кеш/түн», «Ассалаумағалейкум»,
// «Саламатсыз ба», «Армысыз» и их транслитерированные варианты.
const FORBIDDEN_KZ_GREETING_ALT =
  '(?:с[әа]леметс[іи]з(?:дер)?\\s*(?:бе|ба|ме|ма)|с[әа]ламатсыз(?:дар)?\\s*(?:ба|бе|ма|ме)|[қк]айырлы\\s+(?:та[ңн]|кеш|т[үу]н)|ассалаума[ғг]алейкум|ассаламу\\s*алейкум|ассаламалейкум|ассалам\\s*алейкум|с[аә]л[ае]м\\s+алейкум|с[әа]лем|армысыз(?:дар)?)';
const FORBIDDEN_KZ_GREETING_DETECT_RE = new RegExp(
  `(?<![\\p{L}])${FORBIDDEN_KZ_GREETING_ALT}(?![\\p{L}])`,
  'iu',
);
const FORBIDDEN_KZ_GREETING_REPLACE_RE = new RegExp(
  `(?<![\\p{L}])${FORBIDDEN_KZ_GREETING_ALT}(?![\\p{L}])`,
  'giu',
);

export function usesForbiddenKzGreeting(text: string | null | undefined): boolean {
  return FORBIDDEN_KZ_GREETING_DETECT_RE.test(text ?? '');
}

/**
 * Заменяет любое запрещённое казахское приветствие («Сәлеметсіз бе», «Сәлем», «Қайырлы таң»,
 * «Қайырлы кеш», «Ассалаумағалейкум» и др.) на каноническое «Қайырлы күн» с сохранением регистра
 * первой буквы и удалением случайного повтора.
 */
export function enforceKazakhOnlyGreeting(text: string): string {
  if (!FORBIDDEN_KZ_GREETING_DETECT_RE.test(text)) return text;
  const replaced = text.replace(FORBIDDEN_KZ_GREETING_REPLACE_RE, (match) =>
    startsUppercase(match) ? 'Қайырлы күн' : 'қайырлы күн',
  );
  return replaced.replace(/([қк]айырлы\s+күн)[!.,:\s]+қайырлы\s+күн(?![\p{L}])/giu, '$1');
}

/**
 * Раздел 26: рекомендует ли бот медприбор (тонометр/пульсоксиметр/…) в ответ на запрос о подарке
 * врачу/медику/коллеге. true = нарушение (ответ надо подавить в фолбэк). ИСКЛЮЧЕНИЕ: если клиент
 * САМ прямо просит прибор именно в подарок (EXPLICIT_DEVICE_GIFT_RE в запросе) — осознанный выбор,
 * нарушение не фиксируем. Срабатывает только при gift-контексте в запросе, поэтому на обычных
 * вопросах наличия/цены прибора (без подарочной темы) возвращает false.
 */
export function recommendsDeviceAsGift(query: string, reply: string): boolean {
  if (!GIFT_CONTEXT_RE.test(query)) return false;
  if (EXPLICIT_DEVICE_GIFT_RE.test(query)) return false;
  return MEDICAL_DEVICE_RE.test(reply);
}

function startsUppercase(word: string): boolean {
  const first = word.charAt(0);
  return first !== '' && first === first.toUpperCase() && first !== first.toLowerCase();
}

function capitalizeFirst(text: string): string {
  return text.length === 0 ? text : text.charAt(0).toUpperCase() + text.slice(1);
}

export function sanitizeMemoryText(text: string): string {
  return text.trim();
}

export function isEmptyRetrievalText(text: string | null | undefined): boolean {
  const value = (text ?? '').trim();
  return value.length === 0 || EMPTY_RAG_RE.test(value);
}

function fail(
  reason: string,
  language: Language,
  evidence: GroundingEvidence,
): { reply: string; fallback: true; reason: string; evidence: GroundingEvidence } {
  return { reply: safeFallback(language), fallback: true, reason, evidence };
}

function containsPrice(text: string): boolean {
  PRICE_RE.lastIndex = 0;
  return PRICE_RE.test(text);
}

/**
 * Все допустимые текстовые представления цены из evidence: сырое число и округления до тысяч
 * (floor/ceil/round — и как «тысячи», и обратно ×1000). Ответ «примерно от 12 до 44 тысяч тенге»
 * содержит числа 12/44, а evidence — 12000/44000: без представлений легитимная фраза глушилась бы.
 */
function priceRepresentations(price: number): string[] {
  const thousands = [Math.floor(price / 1000), Math.ceil(price / 1000), Math.round(price / 1000)];
  const values = new Set<number>([price, ...thousands, ...thousands.map((t) => t * 1000)]);
  return [...values].filter((value) => value > 0).map((value) => String(value));
}

function priceGrounded(text: string, evidence: GroundingEvidence): boolean {
  const prices = extractPrices(text);
  if (prices.length === 0) return true;
  // Цена подтверждена 1С: запрошенный товар (availabilityResults), аналог (find_analog возвращает
  // только доступные аналоги с реальной ценой) или диапазон по категории (categoryPriceRange из
  // check_availability) — иначе гейт глушил бы легитимные «есть за N ₸» / «от X до Y тысяч» в фолбэк.
  const allowed = new Set<string>([
    ...evidence.availabilityResults
      .filter((item) => item.available && item.qty > 0 && typeof item.price === 'number')
      .flatMap((item) => priceRepresentations(item.price as number)),
    ...evidence.analogResults
      .filter((item) => item.available && typeof item.price === 'number')
      .flatMap((item) => priceRepresentations(item.price as number)),
    ...evidence.priceRanges
      .filter((range) => range.count > 0)
      .flatMap((range) => [...priceRepresentations(range.min), ...priceRepresentations(range.max)]),
  ]);
  return prices.every((price) => allowed.has(price));
}

function containsAvailabilityClaim(text: string, intent: FactIntent): boolean {
  // Чисто информационный вопрос о товаре (asksProductInfo) НЕ подлежит availability-grounding:
  // случайное «есть» в объяснении («бывают компрессорные, есть разные виды») — не утверждение о
  // наличии и не должно глушить ответ в фолбэк.
  const asksStock = intent.asksAvailability || intent.asksPrice;
  if (asksStock) {
    // Явный запрос наличия/цены → строгая анти-фабрикация: любое «есть/нет/в наличии» считаем
    // заявлением о наличии (его обязан подтвердить 1С).
    return POSITIVE_AVAILABILITY_RE.test(text) || NEGATIVE_AVAILABILITY_RE.test(text);
  }
  if (intent.asksProduct && !intent.asksProductInfo) {
    // Ответ-подбор (упомянут товар, но вопрос не про сток): claim только по ЯВНОЙ стоковой фразе —
    // бытовое «есть разные виды» / «нет жёсткой фиксации» не глушим ложно (CLAUDE.md §12/§22).
    return STRICT_STOCK_CLAIM_RE.test(text);
  }
  return false;
}

function availabilityGrounded(text: string, evidence: GroundingEvidence): boolean {
  if (!evidence.availabilityChecked) return false;
  // Позитив и негатив проверяем независимо: ответ может содержать оба утверждения сразу («этой
  // модели нет, есть аналог в наличии»). «в наличии» внутри «нет в наличии» вырезаем перед
  // позитивной проверкой (NEGATED_IN_STOCK_RE), чтобы «Сейчас нет в наличии» считалось негативом.
  const negative = NEGATIVE_AVAILABILITY_RE.test(text);
  const positive = POSITIVE_AVAILABILITY_RE.test(text.replace(NEGATED_IN_STOCK_RE, ' '));
  const positiveGrounded =
    evidence.availabilityResults.some((item) => item.available && item.qty > 0) ||
    // Аналог из find_analog (только доступные) обосновывает «есть в наличии» для подбора замены.
    evidence.analogResults.some((item) => item.available) ||
    // Категорийный диапазон (товары в наличии на розничных складах) обосновывает «Да, есть»
    // на вопрос по категории — без этого новый ответ ambiguous-с-диапазоном глушился бы.
    evidence.priceRanges.some((range) => range.count > 0);
  const negativeGrounded =
    evidence.availabilityFoundFalse ||
    evidence.availabilityResults.some((item) => !item.available || item.qty <= 0);
  if (positive && !positiveGrounded) return false;
  if (negative && !negativeGrounded) return false;
  return true;
}

function containsBrandOrModel(text: string): boolean {
  KNOWN_BRAND_MODEL_RE.lastIndex = 0;
  return KNOWN_BRAND_MODEL_RE.test(text);
}

function brandModelGrounded(text: string, evidence: GroundingEvidence): boolean {
  const tokens = extractKnownBrandModelTokens(text);
  if (tokens.length === 0) return true;
  const haystack = [
    ...evidence.kbChunks,
    ...evidence.availabilityResults.map((item) =>
      [item.name, item.category, item.brand, item.productRef].filter(Boolean).join(' '),
    ),
    ...evidence.analogResults.map((item) => [item.name, item.productRef].join(' ')),
  ]
    .join(' ')
    .toLowerCase();
  return tokens.every((token) => haystack.includes(token.toLowerCase()));
}

function hasKbEvidence(evidence: GroundingEvidence): boolean {
  return evidence.kbChunks.some((chunk) => chunk.trim().length > 0);
}

/**
 * Полярные слова отрицания (ru+kz). Нужно для детекции ЛОЖНОГО ОТРИЦАНИЯ канонического адреса:
 * «У нас НЕТ филиала на Ескелді би» — это та же галлюцинация, что и выдумка адреса, только с
 * обратным знаком (инцидент 2026-07-17, Талдыкорган: бот отверг реальный адрес). Без этой проверки
 * гейт считал ответ grounded — ведь токен «Ескелді» в источнике есть.
 */
const CONTACT_NEGATION_RE =
  /(?<![\p{L}])(?:нет|нету|нельзя|отсутствует|отсутству|не\s+(?:находимся|находитесь|находится|существует|работаем|есть)|жоқ|жоқ\p{L}*|бізде\s+жоқ)/iu;

/**
 * Канонические маркеры реального адреса (поля из verifiedContactsSource/DEFAULT_CONTACTS).
 * Если ответ упоминает один из них — считаем, что речь идёт о каноническом адресе, и проверяем
 * полярность: рядом с каноническим маркером не должно быть CONTACT_NEGATION_RE.
 */
const CANONICAL_ADDRESS_RE = /ескелді|ескелди|281/iu;

function contactGrounded(text: string, evidence: GroundingEvidence): boolean {
  const source = evidence.contactsSource;
  if (!source) return false;
  const sourceNorm = normalizeForEvidence(source);

  // 1) ЛОЖНОЕ ОТРИЦАНИЕ канонического адреса: «нет филиала на Ескелді би», «на Ескелди би
  //    отсутствует», «жоқ». Канонический маркер адреса + рядом отрицание → ungrounded. Без этой
  //    проверки токен «Ескелді» матчится в источнике и ответ ложно считается grounded.
  //    Окно 60 символов: в живой речи отрицание и адрес стоят в одном предложении.
  //    CONTACT_NEGATION_RE — литерал без флага g, .test() не зависит от lastIndex.
  if (CANONICAL_ADDRESS_RE.test(text)) {
    const canonMatches = [...text.matchAll(/(?:ескелді|ескелди|281)/giu)];
    for (const m of canonMatches) {
      const start = Math.max(0, (m.index ?? 0) - 60);
      const end = Math.min(text.length, (m.index ?? 0) + 60);
      const window = text.slice(start, end);
      if (CONTACT_NEGATION_RE.test(window)) return false;
    }
  }

  const contacts = extractContactClaims(text);
  if (contacts.length === 0) return true;
  // 2) Каждое НАЗВАНИЕ улицы/филиала из ответа обязано присутствовать в верифицированном источнике.
  //    Раньше сюда подставлялся захардкоженный канон 'Ескелді би, 281' независимо от реального
  //    текста — «ул. Шевченко 114» проходило проверку. Теперь сравниваем РЕАЛЬНЫЕ токены.
  return contacts.every((claim) => sourceNorm.includes(normalizeForEvidence(claim)));
}

function extractPrices(text: string): string[] {
  const matches = text.match(PRICE_RE) ?? [];
  // Из каждого матча извлекаем ВСЕ числовые группы отдельно: «от 60 до 70 тысяч» — это числа
  // 60 и 70, а не склейка «6070». Пробелы-разделители тысяч внутри одного числа схлопываются.
  const out: string[] = [];
  for (const match of matches) {
    const numbers = match.match(/\d[\d\s.,]*/gu) ?? [];
    for (const raw of numbers) {
      const digits = raw.replace(/[^\d]/gu, '');
      if (digits.length > 0) out.push(digits);
    }
  }
  return out;
}

function extractKnownBrandModelTokens(text: string): string[] {
  return uniqueStrings((text.match(KNOWN_BRAND_MODEL_RE) ?? []).map((item) => item.trim()));
}

/**
 * Извлечь из ответа РЕАЛЬНЫЕ контактные «улики» для сравнения с верифицированным источником.
 * Это не парсер адреса, а детектор названий — достаточно, чтобы отличить выдуманную улицу
 * («Шевченко», «Биржан Сала») от канонической («Ескелді би»). Виды извлекаемых токенов:
 *  • телефоны (форматно), время (ЧЧ:ММ), маркер WhatsApp — как раньше;
 *  • НАЗВАНИЯ улиц: 1–3 слова после метки «ул./улица/проспект/пер./мкр», без номера дома
 *    («ул. Шевченко 114» → «Шевченко»; номер дома не извлекаем — он не уникален);
 *  • НАЗВАНИЯ филиалов/адресов без метки: «филиал на/по X», «филиал: X и Y» — для паттерна
 *    инцидента 2026-07-17 («два филиала: Шевченко 114 и Биржан Сала 395»).
 * Телефоны/время/WhatsApp проверяются форматно (есть ли в источнике); названия улиц — каждое
 * должно присутствовать в sourceNorm. Канонический «Ескелді би» присутствует в источнике и
 * проходит, «Шевченко»/«Биржан» — нет → ungrounded_contact.
 */
const STREET_MARKER_RE = /(?:ул\.?|улица|проспект|пер\.?|мкр\.?)\s+([А-ЯA-ZЁІҢҒҚҮӨҰҺ][\p{L}'’.-]*)(?:\s+([А-ЯA-ZЁІҢҒҚҮӨҰҺ][\p{L}'’.-]*))?/gu;
// Имя после «филиал/аптека/адрес/находится» БЕЗ метки улицы: «два филиала: Шевченко 114 и
// Биржан Сала 395». filial\p{L}* — чтобы пройти сквозь окончания (филиала/филиалов) и двоеточие
// («филиала: Шевченко»). «находится на/по/в X» — тоже адресный контекст.
const FILIAL_NAME_RE =
  /(?:филиал\p{L}*|аптек\p{L}*|адрес\p{L}*|находит\p{L}*)\s*[:\-—]?\s*(?:на|по|в)?\s+([А-ЯA-ZЁІҢҒҚҮӨҰҺ][\p{L}'’.-]*)(?:\s+([А-ЯA-ZЁІҢҒҚҮӨҰҺ][\p{L}'’.-]*))?/gu;

function extractContactClaims(text: string): string[] {
  const claims: string[] = [];

  // Телефоны (форматно — сравниваются как есть со строкой источника).
  const phoneMatches = text.match(/\+?\d[\d\s()-]{6,}\d/gu) ?? [];
  claims.push(...phoneMatches);

  // Названия улиц после метки: «ул. Шевченко», «ул. Ескелді би».
  for (const m of text.matchAll(STREET_MARKER_RE)) {
    const g1 = m[1];
    const g2 = m[2];
    if (g1) claims.push(g1);
    if (g2) claims.push(`${g1} ${g2}`);
  }

  // Названия в контексте филиала/аптеки/адреса БЕЗ метки улицы: «два филиала: Шевченко … и
  // Биржан Сала …». Берём оба слова (имя собственное + возможное второе имя собственное).
  for (const m of text.matchAll(FILIAL_NAME_RE)) {
    const g1 = m[1];
    const g2 = m[2];
    if (g1) claims.push(g1);
    if (g2) claims.push(`${g1} ${g2}`);
  }

  // Время и маркер WhatsApp — форматно.
  const timeMatches = text.match(/\b\d{1,2}:\d{2}\b/gu) ?? [];
  claims.push(...timeMatches);
  if (/WhatsApp|ватсап/iu.test(text)) {
    claims.push('WhatsApp');
  }

  return uniqueStrings(claims.filter((claim) => claim.trim().length > 0));
}

function isSafeFallback(text: string): boolean {
  return /уточн|консультант|подскажет|нақтылап|қосамын/iu.test(text) && !containsPrice(text);
}

function normalizeForEvidence(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{N}+]+/gu, '');
}

function limitSentences(text: string, max: number, language: Language): string {
  if (text.length === 0) return '';
  const pieces = text.match(/[^.!?。]+[.!?。]?/gu);
  if (!pieces || pieces.length <= max) return text;
  const separator = text.includes('\n') ? '\n' : ' ';
  const joined = pieces.slice(0, max).join(separator).replace(/[ \t]{2,}/gu, ' ').trim();
  return joined.length > 0 ? joined : safeFallback(language);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null;
}

function stringField(value: Record<string, unknown> | null, key: string): string | null {
  const raw = value?.[key];
  return typeof raw === 'string' && raw.trim().length > 0 ? raw.trim() : null;
}

function numberField(value: Record<string, unknown> | null, key: string): number | null {
  const raw = value?.[key];
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : null;
}

function arrayOfStrings(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    : [];
}

function uniqueStrings(items: string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of items) {
    const key = item.trim();
    if (key.length === 0 || seen.has(key)) continue;
    seen.add(key);
    result.push(key);
  }
  return result;
}
