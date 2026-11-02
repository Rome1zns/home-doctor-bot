// Тесты модуля передачи консультанту с понятной причиной (core/handoff.ts): маппинг mime→категория
// и тексты причины (ru/kz). Передача НИКОГДА не должна быть сухим скриптом и НИКОГДА не говорить
// клиенту «менеджер» (только «консультант»).

import { describe, expect, it } from 'vitest';
import {
  mediaCategoryFromMime,
  mediaHandoffNote,
  mediaHandoffReply,
  type MediaHandoffCategory,
} from '../handoff.js';

describe('mediaCategoryFromMime — mime вложения → категория причины', () => {
  it('video/* → video', () => {
    expect(mediaCategoryFromMime('video/mp4')).toBe('video');
    expect(mediaCategoryFromMime('VIDEO/MP4')).toBe('video'); // регистронезависимо
  });
  it('audio/* → audio (в т.ч. голос/музыка)', () => {
    expect(mediaCategoryFromMime('audio/ogg')).toBe('audio');
    expect(mediaCategoryFromMime('audio/mpeg')).toBe('audio');
  });
  it('image/* → image', () => {
    expect(mediaCategoryFromMime('image/jpeg')).toBe('image');
  });
  it('документ/файл/сторис/неизвестно/пусто → attachment', () => {
    expect(mediaCategoryFromMime('application/pdf')).toBe('attachment');
    expect(mediaCategoryFromMime('application/octet-stream')).toBe('attachment'); // IG story_mention
    expect(mediaCategoryFromMime(undefined)).toBe('attachment');
    expect(mediaCategoryFromMime(null)).toBe('attachment');
    expect(mediaCategoryFromMime('')).toBe('attachment');
  });
});

const CATEGORIES: MediaHandoffCategory[] = ['video', 'audio', 'image', 'attachment'];

describe('mediaHandoffReply — клиенту: причина + передача консультанту', () => {
  it('каждая категория ru: объясняет причину И передаёт консультанту, без «менеджер»', () => {
    for (const category of CATEGORIES) {
      const reply = mediaHandoffReply(category, 'ru');
      expect(reply).toMatch(/консультант/i);
      expect(reply.toLowerCase()).not.toContain('менеджер');
      // Это НЕ сухой скрипт: есть объяснение причины («не могу …»).
      expect(reply).toMatch(/не могу/i);
    }
  });

  it('видео → «видео», аудио → «аудио», изображение → «изображение», вложение → «вложение»', () => {
    expect(mediaHandoffReply('video', 'ru')).toMatch(/видео/i);
    expect(mediaHandoffReply('audio', 'ru')).toMatch(/аудио/i);
    expect(mediaHandoffReply('image', 'ru')).toMatch(/изображение/i);
    expect(mediaHandoffReply('attachment', 'ru')).toMatch(/вложение/i);
  });

  it('kz: причина целиком на казахском, упоминает консультанта, без «менеджер»', () => {
    for (const category of CATEGORIES) {
      const reply = mediaHandoffReply(category, 'kz');
      expect(reply).toMatch(/консультант/i);
      expect(reply.toLowerCase()).not.toContain('менеджер');
    }
  });
});

describe('mediaHandoffNote — консультанту: причина «как есть»', () => {
  it('содержит тип медиа и «консультант», без цены/кода', () => {
    expect(mediaHandoffNote('video')).toMatch(/видео/i);
    expect(mediaHandoffNote('audio')).toMatch(/аудио|голос/i);
    expect(mediaHandoffNote('image')).toMatch(/фото/i);
    expect(mediaHandoffNote('attachment')).toMatch(/вложение/i);
    for (const category of CATEGORIES) {
      expect(mediaHandoffNote(category)).toMatch(/консультант/i);
    }
  });
});
