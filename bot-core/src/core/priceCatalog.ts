// Единый источник правды по ценам и ассортименту (пока интеграция 1С отключена).
// Отсюда формируется и текстовый справочник в системном промпте (prompt.ts), и логика
// инструментов (tools.ts), и жёсткий фильтр ответов (guardrails.ts).

import { extractModelTokens } from './productIdentity.js';

export type CatalogPriceMode = 'exact' | 'exact_list' | 'range' | 'from' | 'rental_only';

export interface CatalogEntry {
  readonly id: string;
  readonly group: string;
  readonly family?: string;
  readonly name: string;
  readonly nameKz: string;
  readonly priceMode: CatalogPriceMode;
  readonly minPrice: number | null;
  readonly maxPrice: number | null;
  readonly exactPrices?: readonly number[];
  readonly unit?: { readonly ru: string; readonly kz: string };
  readonly allowedBrands?: readonly string[];
  /** Основные слова товара (должно совпасть хотя бы одно). */
  readonly keywords: readonly string[];
  /** Уточняющие модификаторы подтипа (усиливают оценку только если совпало основное слово). */
  readonly modifiers?: readonly string[];
  readonly excludeIfKeywords?: readonly string[];
}

export const CATALOG_ALLOWED_BRANDS: readonly string[] = [
  'coloplast',
  'колопласт',
  'абуцел',
  'скотчкаст',
  'scotchcast',
  "д'арсонваль",
  'дарсонваль',
  'дорсенваль',
  'ляпко',
  'кузнецова',
];

const EXTERNAL_BRAND_PATTERN =
  '(?:omron|омрон|microlife|микролайф|b\\.?\\s*well|би\\s*велл|little\\s+doctor|литл\\s+доктор|a&d|эй\\s+энд\\s+ди|contour|контур|accu-?chek|акку-?чек|beurer|бойрер|samsung|самсунг|xiaomi|сяоми|medisana|медисана|rossmax|россмакс|nissei|ниссей|armed|армед|ortonica|ортоника|barry|барри|orlett|орлетт|oppo|fosta|фоста|trives|тривес|sigvaris|сигварис|relaxsan|релаксан|bauerfeind|philips|филипс|phillips|braun|браун|pari|пари|yuwell|ювелл|onetouch|ван\\s*тач|satellite|сателлит|bionime|бионайм|gamma|гамма|longevita|dr\\.?\\s*frei|hartmann|хартманн|tena|тена|seni|сени|molicare|моликер|amrus|амрус|ergoforce|эргофорс|bradex|брадекс|compair)';

export const EXTERNAL_BRAND_DETECT_RE = new RegExp(
  `(?<![\\p{L}\\p{N}])${EXTERNAL_BRAND_PATTERN}(?![\\p{L}\\p{N}])`,
  'iu',
);
export const EXTERNAL_BRAND_MATCH_RE = new RegExp(
  `(?<![\\p{L}\\p{N}])${EXTERNAL_BRAND_PATTERN}(?![\\p{L}\\p{N}])`,
  'giu',
);

// Позиции, которых точно нет в прайсе как самостоятельного товара (даже если есть расходник к ним).
interface MissingProductRule {
  readonly id: string;
  readonly label: string;
  readonly labelKz: string;
  readonly match: RegExp;
  readonly unless?: RegExp;
  readonly missingKeywords: readonly string[];
  readonly relatedIds: readonly string[];
}

const MISSING_PRODUCT_RULES: readonly MissingProductRule[] = [
  {
    id: 'hearing-aid-device',
    label: 'слуховые аппараты',
    labelKz: 'есту аппараттары',
    match: /(?:слухов\p{L}*\s+аппарат|есту\s+аппарат)/iu,
    unless: /(?:батаре|элемент|аккумулятор|қорек|батарейк)/iu,
    missingKeywords: ['слухов', 'есту аппарат'],
    relatedIds: ['hearing-aid-batteries'],
  },
  {
    id: 'sound-amplifier',
    label: 'усилители звука',
    labelKz: 'дыбыс күшейткіштер',
    match: /(?:усилител\p{L}*\s+звук|дыбыс\s+күшейткіш)/iu,
    missingKeywords: ['усилител', 'дыбыс күшейткіш'],
    relatedIds: ['hearing-aid-batteries'],
  },
  {
    id: 'oxygen-cocktail',
    label: 'кислородные коктейли и смеси для них',
    labelKz: 'оттегі коктейльдері мен қоспалар',
    match: /(?:кислород\p{L}*\s+коктейл|коктейл\p{L}*\s+(?:для|из|к)\s+кислород|пенообразовател\p{L}*\s+для\s+коктейл|оттегі\s+коктейл)/iu,
    missingKeywords: ['коктейл', 'пенообразовател', 'оттегі коктейл'],
    relatedIds: ['oxygen-concentrator', 'oxygen-cylinder'],
  },
];

export const PRICE_CATALOG: readonly CatalogEntry[] = [
  {
    id: 'wheelchairs',
    group: 'Инвалидные коляски',
    name: 'Инвалидные коляски',
    nameKz: 'Мүгедектер арбасы',
    priceMode: 'exact_list',
    minPrice: 89000,
    maxPrice: 160000,
    exactPrices: [89000, 90000, 92000, 102000, 126000, 160000],
    keywords: ['коляск', 'каляск', 'кресло-коляск', 'арба'],
  },
  {
    id: 'walkers-rollators',
    group: 'Ходунки и роллаторы',
    name: 'Ходунки и роллаторы',
    nameKz: 'Жүруге арналған тіректер (ходунки) мен роллаторлар',
    priceMode: 'exact_list',
    minPrice: 24000,
    maxPrice: 80000,
    exactPrices: [24000, 25000, 27000, 40000, 80000],
    keywords: ['ходунк', 'роллатор', 'ролятор'],
  },
  {
    id: 'crutches-underarm',
    group: 'Костыли',
    family: 'crutches',
    name: 'Костыли подмышечные',
    nameKz: 'Қолтықасты балдақтары',
    priceMode: 'exact',
    minPrice: 15000,
    maxPrice: 15000,
    exactPrices: [15000],
    keywords: ['костыл', 'кастыл', 'подмыш', 'балдақ'],
    modifiers: ['подмыш', 'қолтықаст'],
    excludeIfKeywords: ['подлокот', 'канадк', 'шынтақаст'],
  },
  {
    id: 'crutches-elbow',
    group: 'Костыли',
    family: 'crutches',
    name: 'Костыль подлокотный',
    nameKz: 'Шынтақасты балдағы',
    priceMode: 'exact',
    minPrice: 7000,
    maxPrice: 7000,
    exactPrices: [7000],
    keywords: ['канадк', 'костыл', 'кастыл', 'балдақ', 'балдағ'],
    modifiers: ['подлокот', 'шынтақаст'],
    excludeIfKeywords: ['подмыш', 'қолтықаст'],
  },
  {
    id: 'cane-standard',
    group: 'Трости',
    family: 'canes',
    name: 'Трость',
    nameKz: 'Таяқ (трость)',
    priceMode: 'exact_list',
    minPrice: 5000,
    maxPrice: 6500,
    exactPrices: [5000, 6400, 6500],
    keywords: ['трост', 'таяқ'],
    excludeIfKeywords: ['4-опор', '4 опор', '4х', '4-х', 'четырехопор', 'четырёх', 'тірект', 'скандинав', 'скондинов'],
  },
  {
    id: 'cane-quad',
    group: 'Трости',
    family: 'canes',
    name: 'Трость 4-опорная',
    nameKz: '4 тіректі таяқ',
    priceMode: 'range',
    minPrice: 9000,
    maxPrice: 9500,
    exactPrices: [9000, 9500],
    keywords: ['4-опор', '4 опор', '4х', '4-х', 'четырехопор', 'четырёх', '4 ножк', '4 ночк', 'тірект', '4 тірект', 'төрт тірект'],
    modifiers: ['трост', 'таяқ', 'ножк', 'ночк'],
  },
  {
    id: 'nordic-poles',
    group: 'Скандинавские палки',
    name: 'Скандинавские палки',
    nameKz: 'Скандинавиялық таяқтар',
    priceMode: 'range',
    minPrice: 11000,
    maxPrice: 15000,
    keywords: ['скандинав', 'скондинов', 'палк'],
  },
  {
    id: 'handrails',
    group: 'Поручни и сантехника для ухода',
    name: 'Поручни',
    nameKz: 'Тұтқалар (поручни)',
    priceMode: 'range',
    minPrice: 10000,
    maxPrice: 20000,
    keywords: ['поручн', 'поручен'],
  },
  {
    id: 'commode-chair',
    group: 'Поручни и сантехника для ухода',
    name: 'Стул-туалет',
    nameKz: 'Дәретхана орындығы',
    priceMode: 'range',
    minPrice: 34000,
    maxPrice: 43000,
    keywords: ['стул-туалет', 'стул туалет', 'дәретхана орындығ', 'дәретхана'],
    modifiers: ['туалетн'],
    excludeIfKeywords: ['ванн', 'душ'],
  },
  {
    id: 'bath-chair',
    group: 'Поручни и сантехника для ухода',
    name: 'Стул для ванной',
    nameKz: 'Ваннаға арналған орындық',
    priceMode: 'exact',
    minPrice: 58000,
    maxPrice: 58000,
    exactPrices: [58000],
    keywords: ['стул для ванн', 'стул для душ', 'ванная орындық', 'ваннаға арналған орындық', 'ванна орындығ'],
    excludeIfKeywords: ['туалет', 'дәретхана'],
  },
  {
    id: 'toilet-riser',
    group: 'Поручни и сантехника для ухода',
    name: 'Насадка на унитаз',
    nameKz: 'Унитазға арналған қондырма',
    priceMode: 'range',
    minPrice: 40000,
    maxPrice: 50000,
    keywords: ['насадка на унитаз', 'насадки на унитаз', 'насадку на унитаз', 'унитаз', 'унетаз'],
  },
  {
    id: 'medical-bed',
    group: 'Медицинские кровати и тренажёры',
    name: 'Медицинская кровать',
    nameKz: 'Медициналық кереует',
    priceMode: 'exact',
    minPrice: 310000,
    maxPrice: 310000,
    exactPrices: [310000],
    keywords: ['кроват', 'кереует'],
  },
  {
    id: 'rehab-trainers',
    group: 'Медицинские кровати и тренажёры',
    name: 'Тренажёры реабилитационные',
    nameKz: 'Оңалту тренажерлері',
    priceMode: 'range',
    minPrice: 20000,
    maxPrice: 50000,
    keywords: ['тренажер', 'тренажёр', 'треножор'],
  },
  {
    id: 'swedish-wall',
    group: 'Медицинские кровати и тренажёры',
    name: 'Шведская стенка',
    nameKz: 'Швед қабырғасы',
    priceMode: 'exact',
    minPrice: 90000,
    maxPrice: 90000,
    exactPrices: [90000],
    keywords: ['шведск', 'шведская стенк', 'швед қабырғ'],
  },
  {
    id: 'bandage-postop',
    group: 'Бандажи, корсеты и фиксаторы',
    family: 'bandages',
    name: 'Бандаж послеоперационный',
    nameKz: 'Операциядан кейінгі бандаж',
    priceMode: 'range',
    minPrice: 7500,
    maxPrice: 23000,
    keywords: ['бандаж'],
    modifiers: ['послеоперац'],
    excludeIfKeywords: ['пахов', 'дородов', 'до родов', 'беремен', 'голеностоп', 'плеч', 'иық'],
  },
  {
    id: 'bandage-inguinal',
    group: 'Бандажи, корсеты и фиксаторы',
    family: 'bandages',
    name: 'Бандаж паховый',
    nameKz: 'Шап бандажы',
    priceMode: 'range',
    minPrice: 13000,
    maxPrice: 18000,
    keywords: ['бандаж'],
    modifiers: ['пахов', 'грыж'],
    excludeIfKeywords: ['послеоперац', 'дородов', 'до родов', 'голеностоп', 'плеч', 'иық'],
  },
  {
    id: 'bandage-prenatal',
    group: 'Бандажи, корсеты и фиксаторы',
    family: 'bandages',
    name: 'Бандаж дородовой',
    nameKz: 'Жүктілікке арналған (босануға дейінгі) бандаж',
    priceMode: 'range',
    minPrice: 12000,
    maxPrice: 17000,
    keywords: ['бандаж'],
    modifiers: ['дородов', 'до родов', 'беремен'],
    excludeIfKeywords: ['послеоперац', 'пахов', 'голеностоп', 'плеч', 'иық'],
  },
  {
    id: 'corset-lumbar',
    group: 'Бандажи, корсеты и фиксаторы',
    family: 'corsets',
    name: 'Корсет поясничный',
    nameKz: 'Бел корсеті',
    priceMode: 'range',
    minPrice: 18000,
    maxPrice: 24500,
    keywords: ['корсет', 'карсет'],
    modifiers: ['пояснич'],
    excludeIfKeywords: ['грудопояс'],
  },
  {
    id: 'corset-thoracolumbar',
    group: 'Бандажи, корсеты и фиксаторы',
    family: 'corsets',
    name: 'Корсет грудопоясничный',
    nameKz: 'Кеуде-бел корсеті',
    priceMode: 'range',
    minPrice: 21000,
    maxPrice: 43000,
    keywords: ['корсет', 'карсет'],
    modifiers: ['грудопояс'],
  },
  {
    id: 'knee-fixator',
    group: 'Бандажи, корсеты и фиксаторы',
    family: 'knee',
    name: 'Фиксаторы для колена',
    nameKz: 'Тізе бекіткіштері',
    priceMode: 'range',
    minPrice: 12000,
    maxPrice: 26000,
    keywords: ['фиксатор колен', 'фиксаторы колен', 'фиксатор для колен', 'наколен', 'колен', 'тізе бекіткіш', 'тізе'],
    modifiers: ['фиксатор', 'бекіткіш'],
  },
  {
    id: 'knee-elastic',
    group: 'Бандажи, корсеты и фиксаторы',
    family: 'knee',
    name: 'Наколенники эластичные',
    nameKz: 'Эластикалық тізеқаптар',
    priceMode: 'range',
    minPrice: 3500,
    maxPrice: 7000,
    keywords: ['наколен', 'колен', 'тізеқап'],
    modifiers: ['эластич', 'элостич', 'эластикал'],
  },
  {
    id: 'ankle-bandage',
    group: 'Бандажи, корсеты и фиксаторы',
    family: 'bandages',
    name: 'Бандаж на голеностоп',
    nameKz: 'Тобық бандажы',
    priceMode: 'range',
    minPrice: 3500,
    maxPrice: 24000,
    keywords: ['голеностоп', 'бандаж'],
    modifiers: ['голеностоп'],
    excludeIfKeywords: ['послеоперац', 'пахов', 'дородов', 'плеч', 'иық'],
  },
  {
    id: 'orthoses',
    group: 'Бандажи, корсеты и фиксаторы',
    name: 'Ортезы',
    nameKz: 'Ортездер',
    priceMode: 'range',
    minPrice: 29000,
    maxPrice: 40000,
    keywords: ['ортез'],
  },
  {
    id: 'shoulder-fixator',
    group: 'Бандажи, корсеты и фиксаторы',
    name: 'Фиксатор плечевого сустава',
    nameKz: 'Иық буыны бекіткіші',
    priceMode: 'range',
    minPrice: 11500,
    maxPrice: 17000,
    keywords: ['плечев', 'фиксатор плеч', 'бандаж на плеч', 'иық буын', 'иық'],
    modifiers: ['плеч', 'сустав', 'фиксатор', 'бекіткіш'],
  },
  {
    id: 'neck-collar-kids',
    group: 'Воротники, осанка и трикотаж',
    family: 'collars',
    name: 'Шейный воротник детский',
    nameKz: 'Балалар мойын жағасы (Шанц)',
    priceMode: 'range',
    minPrice: 2000,
    maxPrice: 3500,
    keywords: ['воротник', 'шанц', 'мойын жаға', 'жағас'],
    modifiers: ['детск', 'балалар', 'шейн', 'шея'],
    excludeIfKeywords: ['взросл', 'ересек'],
  },
  {
    id: 'neck-collar-adult',
    group: 'Воротники, осанка и трикотаж',
    family: 'collars',
    name: 'Шейный воротник взрослый',
    nameKz: 'Ересектер мойын жағасы (Шанц)',
    priceMode: 'range',
    minPrice: 5700,
    maxPrice: 18000,
    keywords: ['воротник', 'шанц', 'мойын жаға', 'жағас'],
    modifiers: ['взросл', 'ересек', 'шейн', 'шея'],
    excludeIfKeywords: ['детск', 'балалар'],
  },
  {
    id: 'posture-corrector-kids',
    group: 'Воротники, осанка и трикотаж',
    family: 'posture',
    name: 'Корректор осанки детский',
    nameKz: 'Балалар мүсін түзеткіші',
    priceMode: 'exact',
    minPrice: 11000,
    maxPrice: 11000,
    exactPrices: [11000],
    keywords: ['корректор осанк', 'коректор осанк', 'корректор', 'коректор', 'осанк', 'мүсін түзеткіш', 'мүсін'],
    modifiers: ['детск', 'балалар'],
    excludeIfKeywords: ['взросл', 'ересек'],
  },
  {
    id: 'posture-corrector-adult',
    group: 'Воротники, осанка и трикотаж',
    family: 'posture',
    name: 'Корректор осанки взрослый',
    nameKz: 'Ересектер мүсін түзеткіші',
    priceMode: 'range',
    minPrice: 12000,
    maxPrice: 18000,
    keywords: ['корректор осанк', 'коректор осанк', 'корректор', 'коректор', 'осанк', 'мүсін түзеткіш', 'мүсін'],
    modifiers: ['взросл', 'ересек'],
    excludeIfKeywords: ['детск', 'балалар'],
  },
  {
    id: 'compression-stockings-1',
    group: 'Воротники, осанка и трикотаж',
    family: 'stockings',
    name: 'Компрессионные чулки 1 класс',
    nameKz: '1-сыныпты компрессиялық шұлықтар',
    priceMode: 'range',
    minPrice: 9000,
    maxPrice: 14000,
    keywords: ['компрессион', 'компресион', 'компрессиял', 'трикотаж', 'трекотаж', 'чулк', 'чулок', 'варикоз'],
    modifiers: ['1кл', '1 кл', '1 класс', '1-сынып', '1 сынып'],
    excludeIfKeywords: ['2кл', '2 кл', '2 класс', '2-сынып', '2 сынып'],
  },
  {
    id: 'compression-stockings-2',
    group: 'Воротники, осанка и трикотаж',
    family: 'stockings',
    name: 'Компрессионные чулки 2 класс',
    nameKz: '2-сыныпты компрессиялық шұлықтар',
    priceMode: 'from',
    minPrice: 14000,
    maxPrice: null,
    keywords: ['компрессион', 'компресион', 'компрессиял', 'трикотаж', 'трекотаж', 'чулк', 'чулок', 'варикоз'],
    modifiers: ['2кл', '2 кл', '2 класс', '2-сынып', '2 сынып'],
    excludeIfKeywords: ['1кл', '1 кл', '1 класс', '1-сынып', '1 сынып'],
  },
  {
    id: 'ortho-insoles',
    group: 'Ортопедия и гипс',
    name: 'Ортопедические стельки',
    nameKz: 'Ортопедиялық ұлтарақтар (стельки)',
    priceMode: 'range',
    minPrice: 11000,
    maxPrice: 20000,
    keywords: ['стельк', 'стелек', 'ұлтарақ'],
  },
  {
    id: 'toe-separators',
    group: 'Ортопедия и гипс',
    name: 'Межпальцевые разделители',
    nameKz: 'Саусақ аралық бөлгіштер',
    priceMode: 'range',
    minPrice: 1500,
    maxPrice: 9000,
    keywords: ['межпальц', 'межпалц', 'разделител', 'розделител', 'саусақ аралық', 'бөлгіш'],
  },
  {
    id: 'ortho-massage-mat',
    group: 'Ортопедия и гипс',
    name: 'Ортопедический массажный коврик',
    nameKz: 'Ортопедиялық массаж кілемшесі',
    priceMode: 'range',
    minPrice: 5000,
    maxPrice: 19500,
    keywords: ['коврик', 'массажный коврик', 'массажные коврик', 'массаж кілемше', 'кілемше'],
    excludeIfKeywords: ['кресл', 'кроват', 'подушк', 'валик', 'волик'],
  },
  {
    id: 'ortho-pillow-sleep',
    group: 'Ортопедия и гипс',
    family: 'pillows',
    name: 'Ортопедическая подушка для сна',
    nameKz: 'Ұйқыға арналған ортопедиялық жастық',
    priceMode: 'range',
    minPrice: 10000,
    maxPrice: 21000,
    keywords: ['подушк', 'жастық'],
    modifiers: ['сна', 'сон', 'спать', 'ұйқы'],
    excludeIfKeywords: ['сиден', 'сидень', 'отыру', 'путешеств', 'саяхат', 'дорог'],
  },
  {
    id: 'ortho-pillow-seat',
    group: 'Ортопедия и гипс',
    family: 'pillows',
    name: 'Ортопедическая подушка на сиденье',
    nameKz: 'Отыруға арналған ортопедиялық жастық',
    priceMode: 'from',
    minPrice: 19500,
    maxPrice: null,
    keywords: ['подушк', 'жастық'],
    modifiers: ['сиден', 'сидень', 'отыру'],
    excludeIfKeywords: ['сна', 'сон', 'ұйқы', 'путешеств', 'саяхат'],
  },
  {
    id: 'ortho-pillow-travel',
    group: 'Ортопедия и гипс',
    family: 'pillows',
    name: 'Ортопедическая подушка для путешествий',
    nameKz: 'Саяхатқа арналған ортопедиялық жастық',
    priceMode: 'from',
    minPrice: 4500,
    maxPrice: null,
    keywords: ['подушк', 'жастық'],
    modifiers: ['путешеств', 'путишеств', 'саяхат', 'дорог'],
    excludeIfKeywords: ['сна', 'сон', 'ұйқы', 'сиден', 'сидень', 'отыру'],
  },
  {
    id: 'scotchcast',
    group: 'Ортопедия и гипс',
    name: 'Гипс Скотчкаст',
    nameKz: 'Скотчкаст полимерлі гипсі',
    priceMode: 'range',
    minPrice: 7000,
    maxPrice: 12000,
    allowedBrands: ['Скотчкаст', 'Scotchcast'],
    keywords: ['гипс', 'скотчкаст', 'скочкаст', 'scotchcast'],
  },
  {
    id: 'adult-diapers',
    group: 'Средства ухода и при стоме',
    name: 'Подгузники',
    nameKz: 'Ересектер жөргегі',
    priceMode: 'exact',
    minPrice: 400,
    maxPrice: 400,
    exactPrices: [400],
    unit: { ru: 'за 1 шт.', kz: '1 данасы' },
    keywords: ['подгузник', 'памперс', 'жөргек', 'жөргег'],
  },
  {
    id: 'urological-pads',
    group: 'Средства ухода и при стоме',
    name: 'Урологические прокладки',
    nameKz: 'Урологиялық төсемелер',
    priceMode: 'range',
    minPrice: 1000,
    maxPrice: 2500,
    keywords: ['урологич', 'урологиял', 'прокладк', 'төсеме'],
  },
  {
    id: 'absorbent-sheets',
    group: 'Средства ухода и при стоме',
    name: 'Впитывающая пелёнка',
    nameKz: 'Ылғал сіңіретін жаялық (пеленка)',
    priceMode: 'from',
    minPrice: 250,
    maxPrice: null,
    unit: { ru: 'за 1 шт.', kz: '1 данасы' },
    keywords: ['пеленк', 'пелёнк', 'пеленко', 'впитывающ'],
  },
  {
    id: 'antidecubitus-mattress',
    group: 'Средства ухода и при стоме',
    name: 'Матрац противопролежневый',
    nameKz: 'Жауырға қарсы матрац',
    priceMode: 'exact',
    minPrice: 25000,
    maxPrice: 25000,
    exactPrices: [25000],
    keywords: ['матрац', 'матрас', 'противопролежн'],
  },
  {
    id: 'antidecubitus-ring',
    group: 'Средства ухода и при стоме',
    name: 'Круг противопролежневый',
    nameKz: 'Жауырға қарсы шеңбер (круг)',
    priceMode: 'range',
    minPrice: 7000,
    maxPrice: 8000,
    keywords: ['круг', 'противопролежн', 'шеңбер'],
    excludeIfKeywords: ['круглосут'],
  },
  {
    id: 'bedpan',
    group: 'Средства ухода и при стоме',
    name: 'Подкладное судно',
    nameKz: 'Науқасқа арналған судно',
    priceMode: 'range',
    minPrice: 3000,
    maxPrice: 4500,
    keywords: ['судно', 'подкладн', 'подклодн'],
  },
  {
    id: 'urinal-catheter',
    group: 'Средства ухода и при стоме',
    family: 'urinals',
    name: 'Мочеприёмник под катетер',
    nameKz: 'Катетерге арналған несеп жинағыш',
    priceMode: 'exact',
    minPrice: 300,
    maxPrice: 300,
    exactPrices: [300],
    keywords: ['мочеприемник', 'мочеприёмник', 'катетер', 'катетор', 'несеп жинағыш'],
    modifiers: ['катетер', 'катетор'],
    excludeIfKeywords: ['утка', 'үйрек', 'детск', 'балалар'],
  },
  {
    id: 'urinal-duck',
    group: 'Средства ухода и при стоме',
    family: 'urinals',
    name: 'Мочеприёмник тип «утка»',
    nameKz: '«Үйрек» типті несеп жинағыш',
    priceMode: 'exact',
    minPrice: 2500,
    maxPrice: 2500,
    exactPrices: [2500],
    keywords: ['мочеприемник', 'мочеприёмник', 'утка', 'үйрек', 'несеп жинағыш'],
    modifiers: ['утка', 'үйрек'],
    excludeIfKeywords: ['катетер', 'катетор', 'детск', 'балалар'],
  },
  {
    id: 'urinal-kids',
    group: 'Средства ухода и при стоме',
    family: 'urinals',
    name: 'Детский сборник мочи',
    nameKz: 'Балалар несеп жинағышы',
    priceMode: 'exact',
    minPrice: 200,
    maxPrice: 200,
    exactPrices: [200],
    keywords: ['сборник мочи', 'мочесборник', 'мочеприемник', 'мочеприёмник', 'несеп жинағыш'],
    modifiers: ['детск', 'балалар'],
    excludeIfKeywords: ['катетер', 'катетор', 'утка', 'үйрек'],
  },
  {
    id: 'colostomy-abucel',
    group: 'Средства ухода и при стоме',
    family: 'colostomy',
    name: 'Калоприёмник Абуцел',
    nameKz: 'Абуцел калоприёмнигі',
    priceMode: 'exact',
    minPrice: 7000,
    maxPrice: 7000,
    exactPrices: [7000],
    allowedBrands: ['Абуцел'],
    keywords: ['калоприемник', 'калоприёмник', 'абуцел', 'стом'],
    excludeIfKeywords: ['coloplast', 'колопласт'],
  },
  {
    id: 'colostomy-coloplast',
    group: 'Средства ухода и при стоме',
    family: 'colostomy',
    name: 'Калоприёмник Coloplast',
    nameKz: 'Coloplast калоприёмнигі',
    priceMode: 'exact',
    minPrice: 1300,
    maxPrice: 1300,
    exactPrices: [1300],
    unit: { ru: 'за 1 шт.', kz: '1 данасы' },
    allowedBrands: ['Coloplast', 'Колопласт'],
    keywords: ['калоприемник', 'калоприёмник', 'coloplast', 'колопласт', 'стом'],
    excludeIfKeywords: ['абуцел'],
  },
  {
    id: 'stoma-foam',
    group: 'Средства ухода и при стоме',
    name: 'Очищающие пенки (уход при стоме)',
    nameKz: 'Тазартатын көбіктер (стома күтімі)',
    priceMode: 'from',
    minPrice: 4000,
    maxPrice: null,
    keywords: ['пенк', 'стом'],
  },
  {
    id: 'stoma-cream',
    group: 'Средства ухода и при стоме',
    name: 'Кремы от раздражения (уход при стоме)',
    nameKz: 'Тітіркенуге қарсы кремдер (стома күтімі)',
    priceMode: 'from',
    minPrice: 4500,
    maxPrice: null,
    keywords: ['крем', 'раздражен', 'роздрожен', 'стом'],
  },
  {
    id: 'tonometer-auto',
    group: 'Медтехника и диагностика',
    family: 'tonometers',
    name: 'Тонометр автоматический',
    nameKz: 'Автоматты тонометр',
    priceMode: 'range',
    minPrice: 15000,
    maxPrice: 105000,
    keywords: ['тонометр', 'давлен', 'қан қысым'],
    modifiers: ['автомат'],
    excludeIfKeywords: ['полуавтомат', 'жартылай', 'механик', 'механич'],
  },
  {
    id: 'tonometer-semiauto',
    group: 'Медтехника и диагностика',
    family: 'tonometers',
    name: 'Тонометр полуавтомат',
    nameKz: 'Жартылай автоматты тонометр',
    priceMode: 'exact',
    minPrice: 12000,
    maxPrice: 12000,
    exactPrices: [12000],
    keywords: ['тонометр', 'давлен', 'қан қысым'],
    modifiers: ['полуавтомат', 'жартылай'],
  },
  {
    id: 'tonometer-manual',
    group: 'Медтехника и диагностика',
    family: 'tonometers',
    name: 'Тонометр механический',
    nameKz: 'Механикалық тонометр',
    priceMode: 'range',
    minPrice: 6500,
    maxPrice: 13000,
    keywords: ['тонометр', 'давлен', 'қан қысым'],
    modifiers: ['механик', 'механич'],
    excludeIfKeywords: ['полуавтомат', 'жартылай', 'автомат'],
  },
  {
    id: 'inhalers',
    group: 'Медтехника и диагностика',
    family: 'inhalers',
    name: 'Ингаляторы',
    nameKz: 'Ингаляторлар',
    priceMode: 'range',
    minPrice: 20000,
    maxPrice: 52000,
    keywords: ['ингалятор', 'инголятор', 'небулайзер'],
    excludeIfKeywords: ['ультразвук', 'ультрозвук'],
  },
  {
    id: 'nebulizer-ultrasonic',
    group: 'Медтехника и диагностика',
    family: 'inhalers',
    name: 'Небулайзер ультразвуковой',
    nameKz: 'Ультрадыбыстық небулайзер',
    priceMode: 'range',
    minPrice: 27000,
    maxPrice: 38500,
    keywords: ['небулайзер', 'ингалятор', 'инголятор'],
    modifiers: ['ультразвук', 'ультрозвук'],
  },
  {
    id: 'glucometer',
    group: 'Медтехника и диагностика',
    name: 'Прибор для измерения сахара (глюкометр)',
    nameKz: 'Қандағы қантты өлшейтін құрал (глюкометр)',
    priceMode: 'range',
    minPrice: 8500,
    maxPrice: 15000,
    keywords: ['глюкометр', 'сахар', 'сахор'],
    excludeIfKeywords: ['тест-полоск', 'тест полоск', 'полоск', 'тест-жолақ', 'тест жолақ', 'жолақ', 'ланцет', 'скарификатор', 'скорефикатор'],
  },
  {
    id: 'glucometer-strips',
    group: 'Медтехника и диагностика',
    name: 'Тест-полоски на глюкометр',
    nameKz: 'Глюкометрге арналған тест-жолақтар',
    priceMode: 'range',
    minPrice: 4000,
    maxPrice: 8000,
    keywords: ['тест-полоск', 'тест полоск', 'полоск', 'тест-жолақ', 'тест жолақ', 'жолақ'],
  },
  {
    id: 'lancets',
    group: 'Медтехника и диагностика',
    name: 'Ланцеты',
    nameKz: 'Ланцеттер',
    priceMode: 'range',
    minPrice: 1500,
    maxPrice: 2500,
    keywords: ['ланцет'],
  },
  {
    id: 'scarificator',
    group: 'Медтехника и диагностика',
    name: 'Автоматический скарификатор',
    nameKz: 'Автоматты скарификатор',
    priceMode: 'exact',
    minPrice: 100,
    maxPrice: 100,
    exactPrices: [100],
    keywords: ['скарификатор', 'скорефикатор'],
  },
  {
    id: 'pulse-oximeter',
    group: 'Медтехника и диагностика',
    name: 'Пульсоксиметры',
    nameKz: 'Пульсоксиметрлер',
    priceMode: 'range',
    minPrice: 14800,
    maxPrice: 25000,
    keywords: ['пульсоксиметр', 'пульсокситетр', 'оксиметр', 'сатурац'],
  },
  {
    id: 'thermometer-noncontact',
    group: 'Медтехника и диагностика',
    family: 'thermometers',
    name: 'Термометр электронный бесконтактный',
    nameKz: 'Байланыссыз электронды термометр',
    priceMode: 'range',
    minPrice: 9000,
    maxPrice: 38000,
    keywords: ['термометр', 'градусник', 'қызу'],
    modifiers: ['бесконтакт', 'безконт', 'инфракрасн', 'байланыссыз'],
    excludeIfKeywords: ['контактн', 'контоктн', 'байланысты', 'ртутн', 'стеклян', 'сынап'],
  },
  {
    id: 'thermometer-contact',
    group: 'Медтехника и диагностика',
    family: 'thermometers',
    name: 'Термометр контактный',
    nameKz: 'Байланысты термометр',
    priceMode: 'range',
    minPrice: 1500,
    maxPrice: 4500,
    keywords: ['термометр', 'градусник', 'қызу'],
    modifiers: ['контакт', 'контокт', 'байланысты'],
    excludeIfKeywords: ['бесконтакт', 'безконт', 'байланыссыз', 'ртутн', 'стеклян', 'сынап'],
  },
  {
    id: 'thermometer-mercury',
    group: 'Медтехника и диагностика',
    family: 'thermometers',
    name: 'Термометр стеклянный ртутный',
    nameKz: 'Шыны сынапты термометр',
    priceMode: 'exact',
    minPrice: 1300,
    maxPrice: 1300,
    exactPrices: [1300],
    keywords: ['термометр', 'градусник', 'қызу'],
    modifiers: ['ртут', 'стеклян', 'сынап', 'шыны'],
  },
  {
    id: 'oxygen-concentrator',
    group: 'Медтехника и диагностика',
    family: 'oxygen',
    name: 'Кислородный концентратор',
    nameKz: 'Оттегі концентраторы',
    priceMode: 'range',
    minPrice: 280000,
    maxPrice: 350000,
    keywords: ['концентратор', 'кислород'],
    excludeIfKeywords: ['баллон', 'болон'],
  },
  {
    id: 'oxygen-cylinder',
    group: 'Медтехника и диагностика',
    family: 'oxygen',
    name: 'Кислородный баллон',
    nameKz: 'Оттегі баллоны',
    priceMode: 'exact',
    minPrice: 12000,
    maxPrice: 12000,
    exactPrices: [12000],
    keywords: ['баллон', 'болон', 'кислород'],
    excludeIfKeywords: ['концентратор'],
  },
  {
    id: 'medical-suction',
    group: 'Медтехника и диагностика',
    name: 'Отсос медицинский',
    nameKz: 'Медициналық сорғыш (отсос)',
    priceMode: 'range',
    minPrice: 45000,
    maxPrice: 97000,
    keywords: ['отсос', 'аспиратор'],
    excludeIfKeywords: ['назальн', 'назалн', 'молокоотсос', 'малокоотсос'],
  },
  {
    id: 'hearing-aid-batteries',
    group: 'Медтехника и диагностика',
    name: 'Батарейки на слуховой аппарат',
    nameKz: 'Есту аппаратына арналған батарейкалар',
    priceMode: 'range',
    minPrice: 1500,
    maxPrice: 2100,
    keywords: ['батарейк', 'баторейк', 'батаре'],
  },
  {
    id: 'irrigator',
    group: 'Медтехника и диагностика',
    name: 'Ирригатор для полости рта',
    nameKz: 'Ауыз қуысына арналған ирригатор',
    priceMode: 'exact',
    minPrice: 39000,
    maxPrice: 39000,
    exactPrices: [39000],
    keywords: ['ирригатор', 'иригатор'],
  },
  {
    id: 'phototherapy-lamp',
    group: 'Медтехника и диагностика',
    name: 'Фотолампа от желтушки',
    nameKz: 'Сарғаюға қарсы фотолампа',
    priceMode: 'rental_only',
    minPrice: null,
    maxPrice: null,
    keywords: ['фотоламп', 'желтушк'],
  },
  {
    id: 'stethoscopes',
    group: 'Медтехника и диагностика',
    name: 'Стетоскопы, фонендоскопы',
    nameKz: 'Стетоскоптар, фонендоскоптар',
    priceMode: 'range',
    minPrice: 4500,
    maxPrice: 18000,
    keywords: ['стетоскоп', 'фонендоскоп'],
  },
  {
    id: 'baby-scales',
    group: 'Медтехника и диагностика',
    name: 'Детские весы',
    nameKz: 'Балалар таразысы',
    priceMode: 'exact',
    minPrice: 72000,
    maxPrice: 72000,
    exactPrices: [72000],
    keywords: ['весы', 'высы', 'таразы'],
  },
  {
    id: 'recirculator',
    group: 'Лампы, воздух и физиотерапия',
    name: 'Облучатель-рециркулятор',
    nameKz: 'Сәулелендіргіш-рециркулятор',
    priceMode: 'range',
    minPrice: 57000,
    maxPrice: 79000,
    keywords: ['облучател', 'рециркулятор', 'рецыркулятор'],
  },
  {
    id: 'bactericidal-lamp',
    group: 'Лампы, воздух и физиотерапия',
    name: 'Бактерицидная лампа, кварц',
    nameKz: 'Бактерицидті / кварц шамы',
    priceMode: 'range',
    minPrice: 18000,
    maxPrice: 40000,
    keywords: ['бактерицид', 'бактерицыд', 'кварц'],
  },
  {
    id: 'salt-lamp',
    group: 'Лампы, воздух и физиотерапия',
    name: 'Солевые лампы',
    nameKz: 'Тұз шамдары',
    priceMode: 'range',
    minPrice: 10000,
    maxPrice: 18000,
    keywords: ['солев', 'тұз шам'],
  },
  {
    id: 'air-humidifier',
    group: 'Лампы, воздух и физиотерапия',
    name: 'Увлажнитель воздуха',
    nameKz: 'Ауа ылғалдандырғыш',
    priceMode: 'range',
    minPrice: 15000,
    maxPrice: 25000,
    keywords: ['увлажнител', 'увложнител', 'ылғалдандырғыш', 'ауа ылғал'],
  },
  {
    id: 'darsonval',
    group: 'Лампы, воздух и физиотерапия',
    name: "Аппарат Д'Арсонваль",
    nameKz: "Д'Арсонваль аппараты",
    priceMode: 'from',
    minPrice: 19000,
    maxPrice: null,
    allowedBrands: ["Д'Арсонваль", 'Дарсонваль'],
    keywords: ['дарсонвал', 'дорсенвал', "д'арсонвал"],
  },
  {
    id: 'lyapko-applicator',
    group: 'Аппликаторы, массажёры и фитнес',
    family: 'applicators',
    name: 'Аппликатор Ляпко',
    nameKz: 'Ляпко аппликаторы',
    priceMode: 'from',
    minPrice: 7000,
    maxPrice: null,
    allowedBrands: ['Ляпко'],
    keywords: ['ляпко', 'аппликатор', 'апплекатор'],
    excludeIfKeywords: ['кузнецов'],
  },
  {
    id: 'kuznetsov-applicator',
    group: 'Аппликаторы, массажёры и фитнес',
    family: 'applicators',
    name: 'Аппликатор Кузнецова',
    nameKz: 'Кузнецов аппликаторы',
    priceMode: 'range',
    minPrice: 2500,
    maxPrice: 10000,
    allowedBrands: ['Кузнецова'],
    keywords: ['кузнецов', 'аппликатор', 'апплекатор'],
    excludeIfKeywords: ['ляпко'],
  },
  {
    id: 'electric-massager',
    group: 'Аппликаторы, массажёры и фитнес',
    name: 'Массажёр электрический',
    nameKz: 'Электр массажер',
    priceMode: 'range',
    minPrice: 6500,
    maxPrice: 20000,
    keywords: ['массажер', 'массажёр', 'массажор'],
    excludeIfKeywords: ['коврик', 'валик', 'волик'],
  },
  {
    id: 'spiky-roller',
    group: 'Аппликаторы, массажёры и фитнес',
    family: 'rollers',
    name: 'Игольчатый валик',
    nameKz: 'Инелі білік (валик)',
    priceMode: 'range',
    minPrice: 1500,
    maxPrice: 29000,
    keywords: ['игольчат', 'иголчат', 'валик', 'волик'],
    excludeIfKeywords: ['реабилитац'],
  },
  {
    id: 'electric-heating-pad',
    group: 'Аппликаторы, массажёры и фитнес',
    name: 'Грелки электрические',
    nameKz: 'Электр жылытқыш (грелка)',
    priceMode: 'range',
    minPrice: 8500,
    maxPrice: 10700,
    keywords: ['грелк'],
  },
  {
    id: 'rehab-roller',
    group: 'Аппликаторы, массажёры и фитнес',
    family: 'rollers',
    name: 'Реабилитационный валик',
    nameKz: 'Оңалту білігі (валик)',
    priceMode: 'exact',
    minPrice: 5000,
    maxPrice: 5000,
    exactPrices: [5000],
    keywords: ['реабилитационный валик', 'валик реабилитац', 'волик реабилитац', 'оңалту біліг'],
    excludeIfKeywords: ['игольчат', 'иголчат'],
  },
  {
    id: 'expander',
    group: 'Аппликаторы, массажёры и фитнес',
    name: 'Эспандер',
    nameKz: 'Эспандер',
    priceMode: 'exact',
    minPrice: 900,
    maxPrice: 900,
    exactPrices: [900],
    keywords: ['эспандер', 'экспандер'],
  },
  {
    id: 'fitball',
    group: 'Аппликаторы, массажёры и фитнес',
    name: 'Фитболы',
    nameKz: 'Фитболдар',
    priceMode: 'exact',
    minPrice: 8000,
    maxPrice: 8000,
    exactPrices: [8000],
    keywords: ['фитбол'],
  },
  {
    id: 'medical-masks',
    group: 'Расходники и косметика',
    name: 'Маски медицинские',
    nameKz: 'Медициналық бетперделер',
    priceMode: 'exact',
    minPrice: 20,
    maxPrice: 20,
    exactPrices: [20],
    unit: { ru: 'за 1 шт.', kz: '1 данасы' },
    keywords: ['маск', 'бетперде'],
    excludeIfKeywords: ['ингалятор', 'инголятор', 'небулайзер', 'кислород', 'концентратор'],
  },
  {
    id: 'shoe-covers',
    group: 'Расходники и косметика',
    name: 'Бахилы',
    nameKz: 'Бахилалар',
    priceMode: 'exact',
    minPrice: 20,
    maxPrice: 20,
    exactPrices: [20],
    unit: { ru: 'за 1 пару', kz: '1 жұбы' },
    keywords: ['бахил'],
  },
  {
    id: 'bandages-gauze',
    group: 'Расходники и косметика',
    name: 'Бинты',
    nameKz: 'Дәке таңғыштар (бинт)',
    priceMode: 'from',
    minPrice: 250,
    maxPrice: null,
    keywords: ['бинт'],
  },
  {
    id: 'gauze',
    group: 'Расходники и косметика',
    name: 'Марля',
    nameKz: 'Дәке (марля)',
    priceMode: 'from',
    minPrice: 600,
    maxPrice: null,
    keywords: ['марл'],
  },
  {
    id: 'plasters',
    group: 'Расходники и косметика',
    name: 'Пластыри',
    nameKz: 'Жабысқақ таңғыштар (пластырь)',
    priceMode: 'range',
    minPrice: 50,
    maxPrice: 700,
    keywords: ['пластыр', 'пластер'],
  },
  {
    id: 'hand-sanitizer',
    group: 'Расходники и косметика',
    name: 'Септик для рук 60 мл',
    nameKz: 'Қолға арналған антисептик (60 мл)',
    priceMode: 'exact',
    minPrice: 600,
    maxPrice: 600,
    exactPrices: [600],
    keywords: ['септик', 'меттик', 'антисептик'],
  },
  {
    id: 'diabetic-cosmetics',
    group: 'Расходники и косметика',
    name: 'Диабетическая уходовая косметика',
    nameKz: 'Диабеттік күтім косметикасы',
    priceMode: 'range',
    minPrice: 6000,
    maxPrice: 10000,
    keywords: ['диабет', 'диобет', 'косметик', 'касметик'],
  },
  {
    id: 'breast-pump-manual',
    group: 'Материнство и детство',
    family: 'breast-pumps',
    name: 'Молокоотсос ручной',
    nameKz: 'Қолмен сүт сауғыш',
    priceMode: 'range',
    minPrice: 1500,
    maxPrice: 22500,
    keywords: ['молокоотсос', 'малокоотсос', 'сүт сауғыш'],
    modifiers: ['ручн', 'қолмен'],
    excludeIfKeywords: ['электр'],
  },
  {
    id: 'breast-pump-electric',
    group: 'Материнство и детство',
    family: 'breast-pumps',
    name: 'Молокоотсос электрический',
    nameKz: 'Электр сүт сауғыш',
    priceMode: 'exact',
    minPrice: 48000,
    maxPrice: 48000,
    exactPrices: [48000],
    keywords: ['молокоотсос', 'малокоотсос', 'сүт сауғыш'],
    modifiers: ['электр'],
    excludeIfKeywords: ['ручн', 'қолмен'],
  },
  {
    id: 'nasal-aspirator',
    group: 'Материнство и детство',
    name: 'Назальный аспиратор',
    nameKz: 'Мұрын аспираторы',
    priceMode: 'range',
    minPrice: 2500,
    maxPrice: 28000,
    keywords: ['назальн', 'назалн', 'аспиратор', 'асператор'],
  },
  {
    id: 'pacifiers',
    group: 'Материнство и детство',
    name: 'Детские соски',
    nameKz: 'Балалар емізігі',
    priceMode: 'range',
    minPrice: 1300,
    maxPrice: 3500,
    keywords: ['соск', 'пустышк', 'емізік', 'емізіг'],
  },
  {
    id: 'gift-bracelets',
    group: 'Медицинские украшения и сувениры',
    name: 'Медицинские браслеты',
    nameKz: 'Медициналық білезіктер',
    priceMode: 'from',
    minPrice: 8500,
    maxPrice: null,
    keywords: ['браслет', 'брослет', 'білезік', 'украшен', 'укрощен', 'сувенир', 'подарок врачу', 'сыйлық'],
  },
  {
    id: 'gift-brooches',
    group: 'Медицинские украшения и сувениры',
    name: 'Броши',
    nameKz: 'Түйреуіштер (брошь)',
    priceMode: 'from',
    minPrice: 3500,
    maxPrice: null,
    keywords: ['брош', 'украшен', 'укрощен', 'сувенир', 'подарок врачу', 'сыйлық'],
  },
  {
    id: 'gift-thermos',
    group: 'Медицинские украшения и сувениры',
    name: 'Термосы',
    nameKz: 'Термостар',
    priceMode: 'exact',
    minPrice: 8000,
    maxPrice: 8000,
    exactPrices: [8000],
    keywords: ['термос', 'термокруж', 'сувенир', 'подарок врачу', 'сыйлық'],
  },
  {
    id: 'gift-tshirts',
    group: 'Медицинские украшения и сувениры',
    name: 'Футболки',
    nameKz: 'Футболкалар',
    priceMode: 'range',
    minPrice: 7000,
    maxPrice: 8000,
    keywords: ['футболк', 'сувенир', 'подарок врачу', 'сыйлық'],
  },
  {
    id: 'gift-pens',
    group: 'Медицинские украшения и сувениры',
    name: 'Ручки',
    nameKz: 'Қаламдар',
    priceMode: 'exact',
    minPrice: 350,
    maxPrice: 350,
    exactPrices: [350],
    keywords: ['ручк', 'қалам', 'сувенир', 'подарок врачу', 'сыйлық'],
    excludeIfKeywords: ['кресл', 'коляск', 'каляск', 'трост', 'костыл', 'ходунк', 'поручн', 'двер', 'сумк'],
  },
  {
    id: 'gift-keychains',
    group: 'Медицинские украшения и сувениры',
    name: 'Брелоки',
    nameKz: 'Салпыншақтар (брелок)',
    priceMode: 'exact',
    minPrice: 500,
    maxPrice: 500,
    exactPrices: [500],
    keywords: ['брелок', 'брилк', 'брелк', 'сувенир', 'подарок врачу', 'сыйлық'],
  },
  {
    id: 'gift-socks',
    group: 'Медицинские украшения и сувениры',
    name: 'Носки',
    nameKz: 'Шұлықтар',
    priceMode: 'exact_list',
    minPrice: 700,
    maxPrice: 1500,
    exactPrices: [700, 1500],
    keywords: ['носк', 'шұлық', 'сувенир', 'подарок врачу', 'сыйлық'],
    excludeIfKeywords: ['компрессион', 'компресион', 'компрессиял', 'варикоз'],
  },
];

export const PRICE_CATALOG_BY_ID: ReadonlyMap<string, CatalogEntry> = new Map(
  PRICE_CATALOG.map((entry) => [entry.id, entry]),
);

function formatNum(n: number): string {
  return Math.round(n)
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
}

export function formatEntryRangeOnly(entry: CatalogEntry, language: 'ru' | 'kz' | 'unknown' = 'ru'): string {
  const isKz = language === 'kz';
  const unitSuffix = entry.unit ? ` (${isKz ? entry.unit.kz : entry.unit.ru})` : '';
  if (entry.priceMode === 'exact_list' && entry.minPrice !== null && entry.maxPrice !== null) {
    if (entry.exactPrices && entry.exactPrices.length === 2) {
      return isKz
        ? `${formatNum(entry.minPrice)} және ${formatNum(entry.maxPrice)} ₸${unitSuffix}`
        : `${formatNum(entry.minPrice)} и ${formatNum(entry.maxPrice)} ₸${unitSuffix}`;
    }
    return isKz
      ? `${formatNum(entry.minPrice)}–${formatNum(entry.maxPrice)} ₸${unitSuffix}`
      : `от ${formatNum(entry.minPrice)} до ${formatNum(entry.maxPrice)} ₸${unitSuffix}`;
  }
  return formatEntryPricePhrase(entry, language);
}

export function formatEntryPricePhrase(entry: CatalogEntry, language: 'ru' | 'kz' | 'unknown' = 'ru'): string {
  const isKz = language === 'kz';
  const currency = '₸';
  const unitSuffix = entry.unit ? ` (${isKz ? entry.unit.kz : entry.unit.ru})` : '';

  if (entry.priceMode === 'rental_only') {
    return isKz ? 'тек жалға беріледі' : 'только в аренду';
  }
  if (entry.priceMode === 'from' && entry.minPrice !== null) {
    return isKz
      ? `${formatNum(entry.minPrice)} ${currency} бастап${unitSuffix}`
      : `от ${formatNum(entry.minPrice)} ${currency}${unitSuffix}`;
  }
  if (entry.priceMode === 'exact' && entry.minPrice !== null) {
    return `${formatNum(entry.minPrice)} ${currency}${unitSuffix}`;
  }
  if (entry.priceMode === 'exact_list' && entry.exactPrices && entry.exactPrices.length > 0) {
    const min = entry.minPrice ?? entry.exactPrices[0]!;
    const max = entry.maxPrice ?? entry.exactPrices[entry.exactPrices.length - 1]!;
    const listStr = entry.exactPrices.map(formatNum).join(', ');
    if (entry.exactPrices.length === 2) {
      return isKz
        ? `${formatNum(min)} және ${formatNum(max)} ${currency}${unitSuffix}`
        : `${formatNum(min)} и ${formatNum(max)} ${currency}${unitSuffix}`;
    }
    return isKz
      ? `${formatNum(min)}–${formatNum(max)} ${currency} (нұсқалар: ${listStr} ${currency})${unitSuffix}`
      : `от ${formatNum(min)} до ${formatNum(max)} ${currency} (варианты: ${listStr} ${currency})${unitSuffix}`;
  }
  if (entry.minPrice !== null && entry.maxPrice !== null) {
    return isKz
      ? `${formatNum(entry.minPrice)}–${formatNum(entry.maxPrice)} ${currency}${unitSuffix}`
      : `от ${formatNum(entry.minPrice)} до ${formatNum(entry.maxPrice)} ${currency}${unitSuffix}`;
  }
  return '';
}

export function formatCatalogSectionForPrompt(): string {
  const lines: string[] = [
    '27. ЕДИНЫЙ ОФИЦИАЛЬНЫЙ СПРАВОЧНИК ЦЕН И АССОРТИМЕНТА (KZT / ₸) (жёстко)',
    '- Это ЕДИНСТВЕННЫЙ источник цен. Называй ТОЛЬКО те суммы и формулировки, которые указаны здесь:',
  ];

  const byGroup = new Map<string, CatalogEntry[]>();
  for (const entry of PRICE_CATALOG) {
    const list = byGroup.get(entry.group) ?? [];
    list.push(entry);
    byGroup.set(entry.group, list);
  }

  for (const [group, items] of byGroup) {
    const formatted = items
      .map((item) => {
        if (item.priceMode === 'rental_only') {
          return `${item.name}: только в аренду (стоимость аренды уточнит консультант)`;
        }
        return `${item.name}: ${formatEntryPricePhrase(item, 'ru')}`;
      })
      .join(' | ');
    lines.push(`  • ${group}: ${formatted}`);
  }

  return lines.join('\n');
}

export interface CatalogLookupResult {
  status:
    | 'matched'
    | 'matched_with_external_model'
    | 'rental_only'
    | 'not_in_catalog'
    | 'partial_with_missing';
  matchedItems: CatalogEntry[];
  relatedItems: CatalogEntry[];
  externalBrandsOrModels: string[];
  missingLabel: string | null;
  missingLabelKz: string | null;
  missingLabels: string[];
  missingLabelsKz: string[];
  missingKeywords: string[];
  requiresConsultantHandoff: boolean;
}

export function findExternalBrandsAndModels(text: string): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  const add = (value: string) => {
    const clean = value.trim();
    const key = clean.toLowerCase();
    if (!clean || CATALOG_ALLOWED_BRANDS.includes(key) || seen.has(key)) return;
    seen.add(key);
    found.push(clean);
  };

  EXTERNAL_BRAND_MATCH_RE.lastIndex = 0;
  for (const m of text.matchAll(EXTERNAL_BRAND_MATCH_RE)) {
    if (m[0]) add(m[0]);
  }
  for (const token of extractModelTokens(text)) {
    // 4-опорная трость (4х) — не модель, а тип опоры
    if (token === '4x' || token === '4х') continue;
    add(token);
  }
  return found;
}

const wordPrefixReCache = new Map<string, RegExp>();

/**
 * Проверка совпадения термина по границе начала слова (`(?<![\p{L}\p{N}])`), чтобы подстрока
 * вроде `'контактн'` не матчила внутри `'бесконтактный'`, а `'автомат'` — внутри `'полуавтомат'`.
 */
export function matchesWordPrefix(lowerText: string, term: string): boolean {
  const lowTerm = term.toLowerCase();
  let re = wordPrefixReCache.get(lowTerm);
  if (!re) {
    const escaped = lowTerm.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
    re = new RegExp(`(?<![\\p{L}\\p{N}])${escaped}`, 'u');
    wordPrefixReCache.set(lowTerm, re);
  }
  return re.test(lowerText);
}

function entryScore(entry: CatalogEntry, lowerQuery: string): number {
  if (entry.excludeIfKeywords?.some((ex) => matchesWordPrefix(lowerQuery, ex))) {
    return 0;
  }
  let baseScore = 0;
  for (const kw of entry.keywords) {
    if (matchesWordPrefix(lowerQuery, kw)) {
      baseScore += kw.length >= 6 ? 2 : 1;
    }
  }
  if (baseScore === 0) return 0;
  let modScore = 0;
  if (entry.modifiers) {
    for (const mod of entry.modifiers) {
      if (matchesWordPrefix(lowerQuery, mod)) {
        modScore += 2;
      }
    }
  }
  return baseScore + modScore;
}

export function matchesMissingProduct(text: string): boolean {
  const lower = text.toLowerCase().trim();
  if (lower.length === 0) return false;
  return MISSING_PRODUCT_RULES.some(
    (rule) => rule.match.test(lower) && (!rule.unless || !rule.unless.test(lower)),
  );
}

/**
 * Распознаётся ли в тексте хотя бы один товар из официального прайса (`PRICE_CATALOG`) или
 * из списка отсутствующих позиций (`MISSING_PRODUCT_RULES`). Используется в `classifyIntent`
 * (guardrails.ts), чтобы 100% RU/KZ наименований гарантированно форсили `check_availability`.
 */
export function matchesCatalogProductOrMissing(text: string): boolean {
  const lower = text.toLowerCase().trim();
  if (lower.length === 0) return false;
  if (matchesMissingProduct(lower)) {
    return true;
  }
  return PRICE_CATALOG.some((entry) => entryScore(entry, lower) > 0);
}

export function lookupPriceCatalog(query: string): CatalogLookupResult {
  const lower = query.toLowerCase().trim();
  const externalBrandsOrModels = findExternalBrandsAndModels(query);

  // 1. Проверка явных отсутствующих товаров (напр. сам слуховой аппарат, когда в прайсе только батарейки)
  const missingLabels: string[] = [];
  const missingLabelsKz: string[] = [];
  const missingKeywords: string[] = [];
  const relatedItems: CatalogEntry[] = [];
  const seenRelated = new Set<string>();
  let matchedOxygenCocktailRule = false;
  for (const rule of MISSING_PRODUCT_RULES) {
    if (rule.match.test(lower) && (!rule.unless || !rule.unless.test(lower))) {
      if (rule.id === 'oxygen-cocktail') matchedOxygenCocktailRule = true;
      missingLabels.push(rule.label);
      missingLabelsKz.push(rule.labelKz);
      missingKeywords.push(...rule.missingKeywords);
      for (const entry of PRICE_CATALOG) {
        if (rule.relatedIds.includes(entry.id) && !seenRelated.has(entry.id)) {
          seenRelated.add(entry.id);
          relatedItems.push(entry);
        }
      }
    }
  }

  // 2. Поиск совпадений в каталоге (поддержка единичного и списочного запроса)
  const scored = PRICE_CATALOG.map((entry) => ({ entry, score: entryScore(entry, lower) }))
    .filter((row) => row.score > 0)
    .filter(({ entry }) => {
      // Если клиент спрашивает именно про кислородные коктейли, не превращаем общее слово «кислород»
      // в прямое совпадение концентратора/баллона — они должны идти только как relatedItems,
      // пока клиент явно не назвал «концентратор» или «баллон».
      if (!matchedOxygenCocktailRule) return true;
      if (entry.id === 'oxygen-concentrator') {
        return matchesWordPrefix(lower, 'концентратор');
      }
      if (entry.id === 'oxygen-cylinder') {
        return matchesWordPrefix(lower, 'баллон') || matchesWordPrefix(lower, 'болон');
      }
      return true;
    });

  if (scored.length === 0) {
    return {
      status: 'not_in_catalog',
      matchedItems: [],
      relatedItems,
      externalBrandsOrModels,
      missingLabel: missingLabels[0] ?? null,
      missingLabelKz: missingLabelsKz[0] ?? null,
      missingLabels,
      missingLabelsKz,
      missingKeywords,
      requiresConsultantHandoff: true,
    };
  }

  // Если найдены узкие совпадения и более широкие в том же товарном подсемействе — оставляем
  // специфичные в рамках подсемейства, но не теряем другие товары из той же широкой группы в
  // списочных запросах.
  const maxByFamily = new Map<string, number>();
  for (const { entry, score } of scored) {
    const fam = entry.family ?? entry.id;
    const prev = maxByFamily.get(fam) ?? 0;
    if (score > prev) maxByFamily.set(fam, score);
  }
  const matchedItems = scored
    .filter(({ entry, score }) => score === maxByFamily.get(entry.family ?? entry.id))
    .map(({ entry }) => entry);

  if (missingLabels.length > 0) {
    const matchedIds = new Set(matchedItems.map((e) => e.id));
    const dedupedRelated = relatedItems.filter((e) => !matchedIds.has(e.id));
    return {
      status: 'partial_with_missing',
      matchedItems,
      relatedItems: dedupedRelated,
      externalBrandsOrModels,
      missingLabel: missingLabels[0] ?? null,
      missingLabelKz: missingLabelsKz[0] ?? null,
      missingLabels,
      missingLabelsKz,
      missingKeywords,
      requiresConsultantHandoff: true,
    };
  }

  const allRentalOnly = matchedItems.every((e) => e.priceMode === 'rental_only');
  if (allRentalOnly) {
    return {
      status: 'rental_only',
      matchedItems,
      relatedItems: [],
      externalBrandsOrModels,
      missingLabel: null,
      missingLabelKz: null,
      missingLabels: [],
      missingLabelsKz: [],
      missingKeywords: [],
      requiresConsultantHandoff: true,
    };
  }

  const hasRentalOnly = matchedItems.some((e) => e.priceMode === 'rental_only');

  if (externalBrandsOrModels.length > 0) {
    return {
      status: 'matched_with_external_model',
      matchedItems,
      relatedItems: [],
      externalBrandsOrModels,
      missingLabel: null,
      missingLabelKz: null,
      missingLabels: [],
      missingLabelsKz: [],
      missingKeywords: [],
      requiresConsultantHandoff: true,
    };
  }

  return {
    status: 'matched',
    matchedItems,
    relatedItems: [],
    externalBrandsOrModels: [],
    missingLabel: null,
    missingLabelKz: null,
    missingLabels: [],
    missingLabelsKz: [],
    missingKeywords: [],
    requiresConsultantHandoff: hasRentalOnly,
  };
}

export interface AllowedPriceSpecs {
  readonly full: Set<string>;
  readonly thousands: Set<string>;
}

/**
 * Допустимые числовые значения цены для одной позиции каталога с разделением:
 *  - `full`: полные числа цены (для «19 000 ₸»);
 *  - `thousands`: сокращения `n / 1000` (только для фрагментов с единицей «тыс»/«мың»).
 * Для открытого диапазона `from` разрешено только `minPrice` (верхнюю границу выдумывать нельзя).
 */
export function allowedPriceSpecsForEntry(
  entry: Pick<CatalogEntry, 'priceMode' | 'minPrice' | 'maxPrice' | 'exactPrices'>,
): AllowedPriceSpecs {
  const full = new Set<string>();
  const thousands = new Set<string>();
  const addNum = (n: number | null | undefined) => {
    if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0) return;
    full.add(String(Math.round(n)));
    if (n >= 1000 && n % 1000 === 0) {
      thousands.add(String(n / 1000));
    }
  };

  if (entry.priceMode === 'rental_only') return { full, thousands };
  if (entry.priceMode === 'from') {
    addNum(entry.minPrice);
    return { full, thousands };
  }
  if (entry.exactPrices) {
    for (const p of entry.exactPrices) addNum(p);
  }
  addNum(entry.minPrice);
  addNum(entry.maxPrice);
  return { full, thousands };
}

export function allowedPriceNumbersForEntry(entry: CatalogEntry): Set<string> {
  const specs = allowedPriceSpecsForEntry(entry);
  return new Set([...specs.full, ...specs.thousands]);
}

/** Все числа цен, вообще существующие в официальном прайсе. */
export function allCatalogPriceNumbers(): Set<string> {
  const all = new Set<string>();
  for (const entry of PRICE_CATALOG) {
    for (const num of allowedPriceNumbersForEntry(entry)) {
      all.add(num);
    }
  }
  return all;
}

/** Вырезать из сырого текста (например, из LightRAG) посторонние бренды/модели и цены. */
export function sanitizeExternalKnowledgeText(text: string): string {
  return text
    .replace(
      /от\s*\d[\d\s.,]*\s*(?:до|[-–—])\s*\d[\d\s.,]*\s*(?:тыс\p{L}*|мың)?(?:\s*(?:₸|тенге|теңге|тнг|тг\.?|kzt))?|от\s*\d[\d\s.,]*\s*до\s*\d[\d\s.,]*\s*(?:₸|тенге|теңге|тнг|тг\.?|kzt)|\d[\d\s.,]*\s*(?:тыс\p{L}*|мың)(?:\s*(?:₸|тенге|теңге|тнг|тг\.?|kzt))?|\d[\d\s.,]*\s*(?:₸|тенге|теңге|тнг|тг\.?|kzt)|(?:~|примерно|около|шамамен)\s*\d[\d\s.,]*/giu,
      '',
    )
    .replace(EXTERNAL_BRAND_MATCH_RE, '')
    .replace(/\b[A-Za-z]{1,4}-?\d{1,5}[A-Za-z0-9-]*\b/gu, '')
    .replace(/\s{2,}/gu, ' ')
    .trim();
}
