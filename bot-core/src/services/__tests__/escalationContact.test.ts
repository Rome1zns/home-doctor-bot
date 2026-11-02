// OWNER: PROMPT 6 (Эскалация) — чистые юнит-тесты шаблона уведомления buildManagerMessage.
// Фокус: закрытие утечки телефона/города (инцидент фантомных эскалаций 2026-07-17) и формат шаблона
// (wa.me для WhatsApp, причина пустого города). Без БД — buildManagerMessage это чистая функция.

import { describe, expect, it } from 'vitest';
import { buildManagerMessage } from '../escalation.js';
import type { ChannelAdapter } from '../../domain/index.js';
import type { EscalateInput } from '../../domain/escalation.js';

/** Канал БЕЗ getContactInfo (Instagram-сценарий / холодный кэш) — резолвер недоступен. */
const bareChannel: ChannelAdapter = {} as ChannelAdapter;

/** Канал С getContactInfo: имитирует Baileys (номер резолвится из senderPn, LID не отдаём). */
function channelWithContact(phoneByJid: Record<string, { phone?: string; name?: string }>): ChannelAdapter {
  return {
    getContactInfo(jid: string) {
      return phoneByJid[jid];
    },
  } as unknown as ChannelAdapter;
}

const VIDEO_NOTE = 'Клиент прислал видео — бот не обрабатывает медиа, требуется консультант.';

describe('buildManagerMessage — утечка телефона (инцидент 2026-07-17)', () => {
  it('WhatsApp LID: номер резолвится из getContactInfo (канальный кэш)', () => {
    const input: EscalateInput = {
      conversationId: 'c-1',
      reason: 'out_of_scope',
      note: VIDEO_NOTE,
      context: {
        phone: '106390936916097@lid',
        clientName: 'Айгуль',
        channel: 'baileys',
      },
    };
    const channel = channelWithContact({
      '106390936916097@lid': { phone: '77011234567', name: 'Айгуль' },
    });
    const text = buildManagerMessage(input, channel, 'baileys');
    expect(text).toContain('+77011234567');
    expect(text).toContain('https://wa.me/77011234567');
    expect(text).not.toContain('@lid'); // приватный LID никогда не уходит
  });

  it('WhatsApp LID: холодный кэш + clients.phone в context (backsup) → номер показан', () => {
    // Сценарий: getContactInfo промахнулся, но ФИКС 2 (enrichContextFromDb) подложил реальный номер
    // из clients.phone прямо в context.phone (как обычный номер, не JID).
    const input: EscalateInput = {
      conversationId: 'c-2',
      reason: 'out_of_scope',
      note: VIDEO_NOTE,
      context: {
        phone: '77021234567', // реальный номер из БД (не LID)
        clientName: undefined,
        channel: 'baileys',
      },
    };
    // Канал с холодным кэшем — getContactInfo вернёт undefined.
    const channel = channelWithContact({});
    const text = buildManagerMessage(input, channel, 'baileys');
    expect(text).toContain('+77021234567');
    expect(text).toContain('wa.me/77021234567');
  });

  it('WhatsApp LID: холодный кэш, телефона НЕТ нигде → «не определён» (не мусор)', () => {
    const input: EscalateInput = {
      conversationId: 'c-3',
      reason: 'out_of_scope',
      note: VIDEO_NOTE,
      context: {
        phone: '106390936916097@lid',
        clientName: 'Айгуль',
        channel: 'baileys',
      },
    };
    const text = buildManagerMessage(input, bareChannel, 'baileys');
    expect(text).toContain('не определён');
    expect(text).not.toContain('@lid');
    expect(text).not.toContain('wa.me');
  });

  it('Instagram без username → «не определён», без краша, без wa.me', () => {
    const input: EscalateInput = {
      conversationId: 'c-4',
      reason: 'out_of_scope',
      note: VIDEO_NOTE,
      context: {
        phone: '987654321', // IGSID — не телефон
        channel: 'instagram',
      },
    };
    const text = buildManagerMessage(input, bareChannel, 'instagram');
    expect(text).toContain('Instagram');
    expect(text).toContain('не определён');
    expect(text).not.toContain('wa.me');
    expect(text).not.toContain('+987654321'); // IGSID не показываем как телефон
  });

  it('Instagram с @username → показан, без wa.me', () => {
    const input: EscalateInput = {
      conversationId: 'c-5',
      reason: 'manual',
      context: {
        phone: '987654321',
        username: 'aigul_kz',
        channel: 'instagram',
      },
    };
    const text = buildManagerMessage(input, bareChannel, 'instagram');
    expect(text).toContain('@aigul_kz');
    expect(text).not.toContain('wa.me');
  });
});

describe('buildManagerMessage — город: прямая передача + причина пустого (ФИКС 3/4)', () => {
  it('видео + city в context → город показан (не «не указан»)', () => {
    const input: EscalateInput = {
      conversationId: 'c-6',
      reason: 'out_of_scope',
      note: VIDEO_NOTE,
      context: {
        phone: '77031234567',
        clientName: 'Айгуль',
        city: 'Талдыкорган',
        channel: 'baileys',
      },
    };
    const text = buildManagerMessage(input, bareChannel, 'baileys');
    expect(text).toContain('Город: Талдыкорган');
  });

  it('видео + город пустой → причина «передача на медиа» (не сухое «не указан»)', () => {
    const input: EscalateInput = {
      conversationId: 'c-7',
      reason: 'out_of_scope',
      note: VIDEO_NOTE,
      context: { phone: '77041234567', channel: 'baileys' },
    };
    const text = buildManagerMessage(input, bareChannel, 'baileys');
    expect(text).toMatch(/Город: .*передача на медиа/);
    expect(text).not.toContain('Город: не указан');
  });

  it('сбой обработки (softFail) + пустой город → причина «вне компетенции»', () => {
    const input: EscalateInput = {
      conversationId: 'c-8',
      reason: 'out_of_scope',
      note: 'Сбой обработки сообщения — требуется консультант.',
      context: { phone: '77051234567', channel: 'baileys' },
    };
    const text = buildManagerMessage(input, bareChannel, 'baileys');
    expect(text).toMatch(/Город: .*вне компетенции/);
  });

  it('checkout + пустой город → причина «оформление заказа»', () => {
    const input: EscalateInput = {
      conversationId: 'c-9',
      reason: 'checkout',
      context: { phone: '77061234567', channel: 'baileys' },
    };
    const text = buildManagerMessage(input, bareChannel, 'baileys');
    expect(text).toMatch(/Город: .*оформление заказа/);
  });
});
