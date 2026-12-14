// Управление интерактивным выбором формата общения (1: Текст, 2: Аудио PTT, 3: Меню/Откат)
// Сеть магазинов медтехники и товаров реабилитации «Домашний Доктор»

import fs from 'node:fs';
import path from 'node:path';
import type { Language } from '../domain/index.js';

export type DialogFormat = 'text' | 'audio' | 'undecided';

const STORE_FILE = process.env.DIALOG_FORMAT_STORE_PATH || path.resolve(process.cwd(), '.dialog_format_store.json');

/** TTL хранения выбора — 14 дней (после этого при новом приветствии можно уточнить снова). */
const FORMAT_TTL_MS = 14 * 24 * 60 * 60 * 1000;

function loadStore(): Map<string, { format: DialogFormat; updatedAt: number }> {
  const map = new Map<string, { format: DialogFormat; updatedAt: number }>();
  try {
    if (fs.existsSync(STORE_FILE)) {
      const raw = fs.readFileSync(STORE_FILE, 'utf8');
      const data = JSON.parse(raw);
      for (const [k, v] of Object.entries(data)) {
        if (v && typeof v === 'object' && 'format' in v) {
          map.set(k, v as { format: DialogFormat; updatedAt: number });
        }
      }
    }
  } catch (err) {
    console.error('dialogFormat: ошибка загрузки .dialog_format_store.json:', err);
  }

  // Чистая загрузка из файла без хардкодных принудительных сидов
  return map;
}

const formatStore = loadStore();

function persistStore(): void {
  try {
    const obj = Object.fromEntries(formatStore.entries());
    fs.writeFileSync(STORE_FILE, JSON.stringify(obj, null, 2), 'utf8');
  } catch (err) {
    console.error('dialogFormat: ошибка сохранения .dialog_format_store.json:', err);
  }
}

// Сохраняем исходное состояние сразу после загрузки
persistStore();

function expandKeys(keys: string | string[]): string[] {
  const rawList = Array.isArray(keys) ? keys : [keys];
  const result = new Set<string>();
  for (const k of rawList) {
    if (!k || typeof k !== 'string') continue;
    const clean = k.trim();
    if (!clean) continue;
    result.add(clean);
    if (clean.includes('@')) {
      const user = clean.split('@')[0];
      if (user) result.add(user);
    }
    const digits = clean.replace(/\D/g, '');
    if (digits.length >= 10 && digits.length <= 13) {
      result.add(digits);
      if (digits.startsWith('7') && digits.length === 11) {
        result.add(`8${digits.slice(1)}`);
      } else if (digits.startsWith('8') && digits.length === 11) {
        result.add(`7${digits.slice(1)}`);
      }
    }
  }
  return Array.from(result);
}

export function getDialogFormat(keys: string | string[]): DialogFormat {
  const keyList = expandKeys(keys);
  for (const k of keyList) {
    const entry = formatStore.get(k);
    if (entry) {
      if (Date.now() - entry.updatedAt > FORMAT_TTL_MS) {
        formatStore.delete(k);
        persistStore();
      } else {
        return entry.format;
      }
    }
  }
  return 'undecided';
}

export function setDialogFormat(keys: string | string[], format: DialogFormat): void {
  const keyList = expandKeys(keys);
  const now = Date.now();
  for (const k of keyList) {
    formatStore.set(k, { format, updatedAt: now });
  }
  persistStore();
}

export function clearDialogFormat(keys: string | string[]): void {
  const keyList = expandKeys(keys);
  for (const k of keyList) {
    formatStore.delete(k);
  }
  persistStore();
}

export type FormatTrigger = 'set_text' | 'set_audio' | 'menu';

/**
 * Проверка текста на команды переключения формата:
 * - Слэш-команды (/1, /2, /3, а также чистые цифры 1, 2, 3)
 * - Естественные фразы («общайся со мной текстом», «прошу общаться со мной текстом», «давай текстом», «пиши текстом», «голосом», «смени формат» и т.д.)
 * - Устойчивость к скрытым символам WhatsApp (BiDi Unicode \u200E / \u200F, \uFEFF, \u00A0).
 * Одиночные цифры 1, 2, 3 принимаются как выбор пункта меню. Фразы с цифрами («мне 2 пачки»)
 * сюда не попадают, так как regex проверяет контекст.
 */
export function parseFormatTrigger(text: string | null | undefined): FormatTrigger | null {
  if (!text) return null;
  const clean = text
    .replace(/[\u200B-\u200F\uFEFF\u00A0\u202A-\u202E]/g, '')
    .replace(/[／＼\\]+/g, '/')
    .trim()
    .toLowerCase()
    .replace(/^[!?,;:)#*—–-]+|[.!?,;:)#*—–-]+$/g, '')
    .trim();

  // 1. Прямые слэш-команды и цифры:
  // /1, \1, #1, 1, 1️⃣, /текст, /text, text, №1, номер 1, пункт 1, 1-пункт, 1-ші, 1ші
  if (/^([/\\#]?1|1️⃣|№\s*1|номер\s*1|пункт\s*1|1\s*[-—]?\s*(пункт|ші)|\/текст|\/text|text)$/i.test(clean)) {
    return 'set_text';
  }

  // /2, \2, #2, 2, 2️⃣, /аудио, /голос, /audio, /voice, audio, voice, №2, номер 2, пункт 2, 2-пункт, 2-ші, 2ші
  if (/^([/\\#]?2|2️⃣|№\s*2|номер\s*2|пункт\s*2|2\s*[-—]?\s*(пункт|ші)|\/аудио|\/голос|\/audio|\/voice|audio|voice)$/i.test(clean)) {
    return 'set_audio';
  }

  // /3, \3, #3, 3, 3️⃣, /меню, /menu, /формат, /format, меню, menu, мәзір, №3, номер 3, пункт 3, 3-пункт, 3-ші, 3ші
  if (/^([/\\#]?3|3️⃣|№\s*3|номер\s*3|пункт\s*3|3\s*[-—]?\s*(пункт|ші)|\/меню|\/menu|\/формат|\/format|меню|menu|мәзір)$/i.test(clean)) {
    return 'menu';
  }

  // Защита от товарных сообщений с цифрами или текстом
  if (/(пачк|штук|штуки|шт\b|трост|коляск|глюкометр|ингалятор|матрас|подуш|подгуз|памперс|цена|стоимост|сколько|баға|құн)/i.test(clean)) {
    return null;
  }

  // 2. Естественные фразы: ТЕКСТОВЫЙ РЕЖИМ (set_text)
  const isTextIntent =
    /^(пожалуйста\s+)?(прошу|хочу|давай|давайте|будем|буду|можно|лучше)?\s*(общайся|общаться|общайтесь|пиши|писать|пишите|отвечай|отвечать|отвечайте|говорить|сөйлес|сөйлесейік|жаз|жазу)?\s*(со\s+мной|нам|мне|бірге)?\s*(только|строго|просто)?\s*(текстом|текст|жазбаша|мәтінмен|мәтін\s+арқылы|текстпен|текст\s+арқылы)(\s+пожалуйста)?$/i.test(clean) ||
    /^(текст|текстом|только текст|только текстом|хочу текстом|лучше текстом|давай текстом|давайте текстом|будем текстом|можно текстом|прошу текстом)$/i.test(clean) ||
    /^(перейди|перейти|перейдем|перейдіть|переключи|переключить|переключите|включи|включить|включите|көш|көшейік|ауыс|ауысайық)\s+(на\s+)?(текст|текстовый\s+режим|мәтінге|жазбашаға)$/i.test(clean) ||
    /^(жазбаша|мәтін|мәтінмен|мәтін арқылы|текстпен|текст арқылы|мәтін түрінде|мәтіндік режим)$/i.test(clean) ||
    /^(мәтінмен|жазбаша)\s+сөйлес(ейік|іңіз)?$/i.test(clean);

  if (isTextIntent) return 'set_text';

  // 3. Естественные фразы: ГОЛОСОВОЙ РЕЖИМ (set_audio)
  const isAudioIntent =
    /^(пожалуйста\s+)?(прошу|хочу|давай|давайте|будем|буду|можно|лучше)?\s*(общайся|общаться|общайтесь|говори|говорить|говорите|отвечай|отвечать|отвечайте|сөйлес|сөйлесейік)?\s*(со\s+мной|нам|мне|бірге)?\s*(только|строго|просто)?\s*(голосом|голосовыми(\s+сообщениями)?|голосовые|аудио|аудиосообщениями|дауыспен|дауыстық\s+хабарламамен|дауыс\s+арқылы|аудиомен)(\s+пожалуйста)?$/i.test(clean) ||
    /^(голос|голосом|голосовые|голосовыми|голосовыми сообщениями|только голосом|лучше голосом|давай голосом|давайте голосом|давай голосовыми|давайте голосовыми|можно голосом|прошу голосом)$/i.test(clean) ||
    /^(перейди|перейти|перейдем|переключи|переключить|переключите|включи|включить|включите|көш|көшейік|ауыс|ауысайық)\s+(на\s+)?(голос|голосовой\s+режим|аудио|дауысқа|дауыстық\s+режимге)$/i.test(clean) ||
    /^(аудио|аудиосообщения|аудиосообщениями|дауыс|дауыспен|дауыстық|дауыстық хабарлама|дауыстық хабарламамен|дауыс арқылы|аудиомен)$/i.test(clean) ||
    /^(дауыспен|аудиомен)\s+сөйлес(ейік|іңіз)?$/i.test(clean);

  if (isAudioIntent) return 'set_audio';

  // 4. МЕНЮ / СБРОС (menu)
  const isMenuIntent =
    /^(смени|сменить|смените|поменяй|поменять|поменяйте|измени|изменить|измените|выбрать|выбор|переключи|переключите)\s+формат(а)?(\s+общения)?$/i.test(clean) ||
    /^(покажи|показать|покажите|открой|открыть|откройте)\s+(меню|мәзір|формат|варианты)$/i.test(clean) ||
    /^(формат(ты)?\s+(ауыстыру|өзгерту|таңдау|қайта таңдау))$/i.test(clean) ||
    /^(меню|мәзір|назад|сброс|откат)$/i.test(clean);

  if (isMenuIntent) return 'menu';

  return null;
}

/**
 * Проверка, является ли сообщение ТОЛЬКО приветствием без предметного вопроса по товарам.
 */
export function isGreetingOnly(text: string | null | undefined): boolean {
  if (!text) return false;
  const clean = text.trim().toLowerCase().replace(/[.!?,;)]+$/, '');
  const greetingRegex =
    /^(привет|приветик|здравствуйте|добрый день|добрый вечер|доброе утро|салем|сәлем|сәлеметсіз бе|ассалаумағалейкум|ассаламу алейкум|саламатсыз ба|hello|hi)$/i;
  return greetingRegex.test(clean);
}

/**
 * Интерактивное приветственное меню выбора формата.
 */
export function buildFormatMenuReply(language: Language): string {
  if (language === 'kz') {
    return (
      'Қайырлы күн! «Домашний Доктор» медициналық бұйымдар мен оңалту тауарлары дәріханасы.\n\n' +
      'Сізге қалай сөйлескен ыңғайлы?\n' +
      '/1 — Мәтін арқылы 💬\n' +
      '/2 — Дауыстық хабарламалармен 🎙️\n\n' +
      '(/1 немесе /2 пәрменін жіберіңіз. Кез келген уақытта /3 немесе «Мәзір» деп жазып, форматты өзгерте аласыз)'
    );
  }

  return (
    'Здравствуйте! Аптека медтехники и товаров реабилитации «Домашний Доктор».\n\n' +
    'Как вам удобнее общаться?\n' +
    '/1 — Текстом 💬\n' +
    '/2 — Голосовыми сообщениями 🎙️\n\n' +
    '(Отправьте /1 или /2. В любой момент вы можете написать /3 или «Меню», чтобы изменить выбор)'
  );
}

/**
 * Подтверждение выбора формата (1 или 2).
 */
export function buildFormatSetReply(format: 'text' | 'audio', language: Language): string {
  if (language === 'kz') {
    if (format === 'text') {
      return 'Қабылданды! Мәтін арқылы сөйлесеміз. Қандай медициналық тауар бойынша көмек керек?';
    }
    return 'Тамаша, дауыстық хабарламаларға көшемін! Қандай тауар немесе сұрақ бойынша көмектесейін?';
  }

  if (format === 'text') {
    return 'Принято! Будем общаться текстом. Чем могу помочь по товарам медтехники и реабилитации?';
  }
  return 'Отлично, перехожу на голосовые сообщения! Подскажите, какой товар вас интересует?';
}

/**
 * Ответ при нажатии 3 / «Меню» (откат и сброс выбора).
 */
export function buildFormatResetReply(language: Language): string {
  if (language === 'kz') {
    return (
      'Әрине! Форматты қайта таңдаңыз:\n' +
      '/1 — Мәтін арқылы 💬\n' +
      '/2 — Дауыстық хабарламалар 🎙️'
    );
  }

  return (
    'Без проблем! Выберите удобный формат общения:\n' +
    '/1 — Текстом 💬\n' +
    '/2 — Голосовыми сообщениями 🎙️'
  );
}
