// OWNER: фильтр WhatsApp Business «Away/Greeting Message» (инцидент 2026-08-04).
//
// Сервер WhatsApp шлёт автоответ вне рабочих часов как ИСХОДЯЩЕЕ с номера бота (fromMe=true).
// Без этого фильтра handleOutgoing принимает его за живой ответ менеджера и ставит диалог на
// автопаузу — бот молчит, хотя менеджер не отвечал. Тестируем чистую функцию детектора.

import { describe, expect, it } from 'vitest';
import { isWhatsappBusinessAutoReply } from '../baileys.js';

const REAL_AWAY =
  'Сәлеметсіз бе! Сіз жұмыс уақытынан тыс хабарласып тұрсыз.\n' +
  'Біз сізге міндетті түрде 09:00-ден 19:00-ге дейін, күн сайын жауап береміз.\n\n' +
  'Құрметпен, сіздің “Үй Дәрігері” 🩺\n\n' +
  'Здравствуйте! Вы обратились в нерабочее время.\n' +
  'Мы обязательно ответим вам с 09:00 до 19:00, ежедневно.\n\n' +
  'С уважением, ваш «Домашний Доктор» 🩺';

describe('isWhatsappBusinessAutoReply — фильтр WhatsApp Business away/greeting', () => {
  it('реальный двуязычный автоответ (с 🩺, подписью, «нерабочее время») → true', () => {
    expect(isWhatsappBusinessAutoReply(REAL_AWAY)).toBe(true);
  });

  it('только русский блок автоответа → true', () => {
    expect(
      isWhatsappBusinessAutoReply(
        'Здравствуйте! Вы обратились в нерабочее время. С уважением, ваш «Домашний Доктор» 🩺',
      ),
    ).toBe(true);
  });

  it('только казахский блок автоответа → true', () => {
    expect(
      isWhatsappBusinessAutoReply(
        'Құрметпен, сіздің “Үй Дәрігері” 🩺. Жұмыс уақытынан тыс хабарласып тұрсыз.',
      ),
    ).toBe(true);
  });

  it('живой ответ менеджера «С уважением» (один маркер) → false', () => {
    // Подпись одна, но без «нерабочее/🩺/расписания» — это реальный ответ, не авто.
    expect(isWhatsappBusinessAutoReply('Подобрал вам тонометр. С уважением, Ramazan.')).toBe(false);
  });

  it('обычное текстовое сообщение менеджера → false', () => {
    expect(isWhatsappBusinessAutoReply('Да, есть в наличии, приходите.')).toBe(false);
  });

  it('пустой текст / undefined → false', () => {
    expect(isWhatsappBusinessAutoReply('')).toBe(false);
    expect(isWhatsappBusinessAutoReply(undefined)).toBe(false);
    expect(isWhatsappBusinessAutoReply(null)).toBe(false);
  });
});
