import { describe, it, expect } from 'vitest';
import {
  parseFormatTrigger,
  buildFormatMenuReply,
  buildFormatResetReply,
} from '../dialogFormat.js';

describe('dialogFormat: слэш-команды переключения формата (/1, /2, /3)', () => {
  it('распознаёт /1, \\1, /текст как set_text и очищает невидимые символы WhatsApp (BiDi)', () => {
    expect(parseFormatTrigger('/1')).toBe('set_text');
    expect(parseFormatTrigger('\u200e/1')).toBe('set_text');
    expect(parseFormatTrigger('\u200f/1')).toBe('set_text');
    expect(parseFormatTrigger('／1')).toBe('set_text');
    expect(parseFormatTrigger('\\\\1')).toBe('set_text');
    expect(parseFormatTrigger('#1')).toBe('set_text');
    expect(parseFormatTrigger('/текст')).toBe('set_text');
    expect(parseFormatTrigger('/text')).toBe('set_text');
    expect(parseFormatTrigger('  /1.  ')).toBe('set_text');
    expect(parseFormatTrigger('1-пункт')).toBe('set_text');
    expect(parseFormatTrigger('1-ші')).toBe('set_text');
  });

  it('распознаёт /2, \\2, /голос, /аудио как set_audio и очищает BiDi-символы', () => {
    expect(parseFormatTrigger('/2')).toBe('set_audio');
    expect(parseFormatTrigger('\u200e/2')).toBe('set_audio');
    expect(parseFormatTrigger('\u200f/2')).toBe('set_audio');
    expect(parseFormatTrigger('／2')).toBe('set_audio');
    expect(parseFormatTrigger('\\\\2')).toBe('set_audio');
    expect(parseFormatTrigger('#2')).toBe('set_audio');
    expect(parseFormatTrigger('/голос')).toBe('set_audio');
    expect(parseFormatTrigger('/аудио')).toBe('set_audio');
    expect(parseFormatTrigger('/audio')).toBe('set_audio');
    expect(parseFormatTrigger('/voice')).toBe('set_audio');
    expect(parseFormatTrigger('  /2! ')).toBe('set_audio');
  });

  it('распознаёт /3, \\3, /меню, меню, мәзір как menu и очищает BiDi-символы', () => {
    expect(parseFormatTrigger('/3')).toBe('menu');
    expect(parseFormatTrigger('\u200e/3')).toBe('menu');
    expect(parseFormatTrigger('\u200f/3')).toBe('menu');
    expect(parseFormatTrigger('\\\\3')).toBe('menu');
    expect(parseFormatTrigger('#3')).toBe('menu');
    expect(parseFormatTrigger('/меню')).toBe('menu');
    expect(parseFormatTrigger('/menu')).toBe('menu');
    expect(parseFormatTrigger('/формат')).toBe('menu');
    expect(parseFormatTrigger('меню')).toBe('menu');
    expect(parseFormatTrigger('мәзір')).toBe('menu');
  });

  it('распознаёт одиночные цифры 1, 2, 3 и emoji как команды формата', () => {
    expect(parseFormatTrigger('1')).toBe('set_text');
    expect(parseFormatTrigger('2')).toBe('set_audio');
    expect(parseFormatTrigger('3')).toBe('menu');
    expect(parseFormatTrigger('1️⃣')).toBe('set_text');
    expect(parseFormatTrigger('2️⃣')).toBe('set_audio');
    expect(parseFormatTrigger('3️⃣')).toBe('menu');
  });

  it('распознаёт естественные фразы для смены формата (текст / аудио / меню)', () => {
    expect(parseFormatTrigger('текстом')).toBe('set_text');
    expect(parseFormatTrigger('общайся со мной текстом')).toBe('set_text');
    expect(parseFormatTrigger('прошу общаться со мной текстом')).toBe('set_text');
    expect(parseFormatTrigger('общаться текстом')).toBe('set_text');
    expect(parseFormatTrigger('давай общаться текстом')).toBe('set_text');
    expect(parseFormatTrigger('хочу общаться текстом')).toBe('set_text');
    expect(parseFormatTrigger('будем общаться текстом')).toBe('set_text');
    expect(parseFormatTrigger('можно текстом')).toBe('set_text');
    expect(parseFormatTrigger('текстом пожалуйста')).toBe('set_text');
    expect(parseFormatTrigger('пожалуйста текстом')).toBe('set_text');
    expect(parseFormatTrigger('перейдем на текст')).toBe('set_text');
    expect(parseFormatTrigger('перейди на текст')).toBe('set_text');
    expect(parseFormatTrigger('мәтінмен сөйлесейік')).toBe('set_text');
    expect(parseFormatTrigger('жазбаша сөйлесейік')).toBe('set_text');
    expect(parseFormatTrigger('давай текстом')).toBe('set_text');
    expect(parseFormatTrigger('пиши текстом')).toBe('set_text');
    expect(parseFormatTrigger('жазбаша')).toBe('set_text');
    expect(parseFormatTrigger('мәтінмен')).toBe('set_text');

    expect(parseFormatTrigger('голосом')).toBe('set_audio');
    expect(parseFormatTrigger('голосовыми')).toBe('set_audio');
    expect(parseFormatTrigger('давай голосовыми')).toBe('set_audio');
    expect(parseFormatTrigger('прошу общаться голосом')).toBe('set_audio');
    expect(parseFormatTrigger('перейдем на аудио')).toBe('set_audio');
    expect(parseFormatTrigger('дауыспен')).toBe('set_audio');
    expect(parseFormatTrigger('дауыспен сөйлесейік')).toBe('set_audio');

    expect(parseFormatTrigger('смени формат')).toBe('menu');
    expect(parseFormatTrigger('смените формат')).toBe('menu');
    expect(parseFormatTrigger('поменяй формат общения')).toBe('menu');
    expect(parseFormatTrigger('покажи меню')).toBe('menu');
  });

  it('НЕ триггерит переключение на реплики покупателя с цифрами', () => {
    expect(parseFormatTrigger('мне 2 пачки')).toBeNull();
    expect(parseFormatTrigger('1 штуку пожалуйста')).toBeNull();
    expect(parseFormatTrigger('вариант 2')).toBeNull();
    expect(parseFormatTrigger('размер 3')).toBeNull();
    expect(parseFormatTrigger('2 трости со скидкой')).toBeNull();
    expect(parseFormatTrigger('сколько стоит 1 шт')).toBeNull();
  });

  it('buildFormatMenuReply содержит слэш-команды /1 и /2', () => {
    const ruMenu = buildFormatMenuReply('ru');
    expect(ruMenu).toContain('/1 — Текстом 💬');
    expect(ruMenu).toContain('/2 — Голосовыми сообщениями 🎙️');
    expect(ruMenu).toContain('/3');

    const kzMenu = buildFormatMenuReply('kz');
    expect(kzMenu).toContain('/1 — Мәтін арқылы 💬');
    expect(kzMenu).toContain('/2 — Дауыстық хабарламалармен 🎙️');
    expect(kzMenu).toContain('/3');
  });

  it('buildFormatResetReply содержит слэш-команды /1 и /2', () => {
    const ruReset = buildFormatResetReply('ru');
    expect(ruReset).toContain('/1 — Текстом 💬');
    expect(ruReset).toContain('/2 — Голосовыми сообщениями 🎙️');

    const kzReset = buildFormatResetReply('kz');
    expect(kzReset).toContain('/1 — Мәтін арқылы 💬');
    expect(kzReset).toContain('/2 — Дауыстық хабарламалар 🎙️');
  });
});
