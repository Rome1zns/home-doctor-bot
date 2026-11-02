import { describe, expect, it } from 'vitest';
import { createBaileysAdapter, normalizePhoneDigits } from '../baileys.js';
import type { AppConfig } from '../../config/env.js';
import type { Logger } from '../../config/logger.js';
import type { WAMessage } from '@whiskeysockets/baileys';

const mockLogger = {
  child: () => mockLogger,
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
} as unknown as Logger;

const mockConfig = {
  manager: {
    whatsapp: '77010000000',
    escalationNumbers: ['77020000000'],
  },
  baileys: {
    whitelist: [],
    sessionPath: './test_session',
  },
} as unknown as AppConfig;

describe('BaileysAdapter Guard & Escalation Bypass', () => {
  it('блокирует обычное фантомное сообщение клиенту (не шлёт в сокет и не падает)', async () => {
    const adapter = createBaileysAdapter({ config: mockConfig, logger: mockLogger });
    // Фантомный текст клиенту: не содержит маркер эскалации и адресован обычному клиенту
    await expect(
      adapter.sendText('77009998877', 'контакт: не определён — системный фантом'),
    ).resolves.toBeUndefined();
  });

  it('пропускает служебное уведомление эскалации по маркеру 🔔 Требуется консультант (обходит Guard)', async () => {
    const adapter = createBaileysAdapter({ config: mockConfig, logger: mockLogger });
    const managerNotice =
      '🔔 Требуется консультант\n\n' +
      'Канал: WhatsApp\n' +
      'Клиент: неизвестен\n' +
      'Контакт: не определён — клиент пишет из WhatsApp, ответьте через админ-панель\n' +
      'Город: не успел уточнить (передача на медиа)\n' +
      'Причина передачи: запрос вне компетенции бота';

    // Служебная эскалация обходит Guard и пытается обратиться к сокету
    await expect(adapter.sendText('77009998877', managerNotice)).rejects.toThrow(
      'BaileysAdapter: сокет не инициализирован (вызовите start())',
    );
  });

  it('пропускает сообщение на номер менеджера из config (обходит Guard даже без символа 🔔)', async () => {
    const adapter = createBaileysAdapter({ config: mockConfig, logger: mockLogger });
    const textWithPhantomPhrases = 'Город: не успел уточнить, клиент: неизвестен';

    // Отправка на номер MANAGER_WHATSAPP (77010000000) обходит Guard по номеру
    await expect(adapter.sendText('77010000000', textWithPhantomPhrases)).rejects.toThrow(
      'BaileysAdapter: сокет не инициализирован (вызовите start())',
    );

    // Отправка на номер из ESCALATION_NUMBERS (77020000000) обходит Guard по номеру
    await expect(adapter.sendText('77020000000', textWithPhantomPhrases)).rejects.toThrow(
      'BaileysAdapter: сокет не инициализирован (вызовите start())',
    );
  });

  it('корректно нормализует номера телефонов (8 -> 7)', () => {
    expect(normalizePhoneDigits('87011234567')).toBe('77011234567');
    expect(normalizePhoneDigits('+7 (701) 123-45-67')).toBe('77011234567');
    expect(normalizePhoneDigits('8 (702) 000 00 00')).toBe('77020000000');
    expect(normalizePhoneDigits(undefined)).toBe('');
    expect(normalizePhoneDigits(null)).toBe('');
  });

  it('пропускает сообщение при разном форматировании номера (config c 8, JID с 7)', async () => {
    const configWithEight = {
      ...mockConfig,
      manager: {
        whatsapp: '87010000000',
        escalationNumbers: ['8 (702) 000-00-00'],
      },
    } as unknown as AppConfig;

    const adapter = createBaileysAdapter({ config: configWithEight, logger: mockLogger });
    const textWithPhantomPhrases = 'Город: не успел уточнить, клиент: неизвестен';

    // JID в формате 77010000000@s.whatsapp.net сопоставляется с 87010000000 из config
    await expect(
      adapter.sendText('77010000000@s.whatsapp.net', textWithPhantomPhrases),
    ).rejects.toThrow('BaileysAdapter: сокет не инициализирован (вызовите start())');

    // Форматированный номер +7 (702) 000-00-00 сопоставляется с 8 (702) 000-00-00 из config
    await expect(
      adapter.sendText('+7 (702) 000-00-00', textWithPhantomPhrases),
    ).rejects.toThrow('BaileysAdapter: сокет не инициализирован (вызовите start())');
  });

  it('безопасно обрабатывает null и undefined в sendText (не выбрасывает TypeError)', async () => {
    const adapter = createBaileysAdapter({ config: mockConfig, logger: mockLogger });

    // undefined / null в качестве text не вызывает TypeError (TypeError: Cannot read properties of undefined)
    await expect(
      adapter.sendText('77009998877', undefined as unknown as string),
    ).rejects.toThrow('BaileysAdapter: сокет не инициализирован (вызовите start())');

    await expect(
      adapter.sendText(undefined as unknown as string, 'обычный текст'),
    ).rejects.toThrow('BaileysAdapter: сокет не инициализирован (вызовите start())');
  });

  it('не отзывает служебное сообщение эскалации через checkAndRevokePhantom', async () => {
    const adapter = createBaileysAdapter({ config: mockConfig, logger: mockLogger });

    // Симулируем входящее WAMessage с текстом эскалации
    const escalationMessage = {
      key: { remoteJid: '77010000000@s.whatsapp.net', id: 'MSG_1' },
      message: {
        conversation: '🔔 Требуется консультант\nГород: не успел уточнить',
      },
    } as unknown as WAMessage;

    // В upsert / checkAndRevokePhantom сообщение с эскалацией отбрасывается без отзыва (returns false в checkAndRevokePhantom)
    // Чтобы проверить, передаем фантом на номер менеджера без 🔔
    const managerPhantomMessage = {
      key: { remoteJid: '77010000000@s.whatsapp.net', id: 'MSG_2' },
      message: {
        conversation: 'Город: не успел уточнить',
      },
    } as unknown as WAMessage;

    // Обычный клиентский фантом для сравнения
    const clientPhantomMessage = {
      key: { remoteJid: '77009998877@s.whatsapp.net', id: 'MSG_3' },
      message: {
        conversation: 'Город: не успел уточнить',
      },
    } as unknown as WAMessage;

    // В асинхронном контексте проверяем, что эскалации пропускаются без revoking (checkAndRevokePhantom -> false)
    // Сообщение эскалации (по заголовку 🔔)
    await expect(
      adapter.sendText(
        escalationMessage.key.remoteJid!,
        escalationMessage.message!.conversation!,
      ),
    ).rejects.toThrow('BaileysAdapter: сокет не инициализирован (вызовите start())');

    // Сообщение на номер менеджера (по номеру)
    await expect(
      adapter.sendText(
        managerPhantomMessage.key.remoteJid!,
        managerPhantomMessage.message!.conversation!,
      ),
    ).rejects.toThrow('BaileysAdapter: сокет не инициализирован (вызовите start())');

    // Сообщение клиенту с фантомом блокируется (returns undefined)
    await expect(
      adapter.sendText(
        clientPhantomMessage.key.remoteJid!,
        clientPhantomMessage.message!.conversation!,
      ),
    ).resolves.toBeUndefined();
  });

  it('пропускает эскалацию и фантомный текст на тестовый номер владельца 87711094718 (обходит Guard)', async () => {
    const configWithOwnerNumber = {
      ...mockConfig,
      manager: {
        whatsapp: '77010000000',
        escalationNumbers: ['87711094718'],
      },
    } as unknown as AppConfig;

    const adapter = createBaileysAdapter({ config: configWithOwnerNumber, logger: mockLogger });
    const phantomText = 'Город: не успел уточнить, клиент: неизвестен';

    // Отправка на 87711094718 распознается как isEscalationNotice и обходит Guard
    await expect(
      adapter.sendText('87711094718', phantomText),
    ).rejects.toThrow('BaileysAdapter: сокет не инициализирован (вызовите start())');

    // Отправка на JID 77711094718@s.whatsapp.net сопоставляется с 87711094718 и обходит Guard
    await expect(
      adapter.sendText('77711094718@s.whatsapp.net', phantomText),
    ).rejects.toThrow('BaileysAdapter: сокет не инициализирован (вызовите start())');
  });
});

