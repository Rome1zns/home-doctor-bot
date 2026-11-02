// OWNER: PROMPT 2 — тесты белого списка. Ключевое (аудит §5.1): baileys + пустой список =
// fail-closed (deny-all); прод-каналы (cloud) + пустой = allow-all.

import { describe, expect, it } from 'vitest';
import type { AppConfig } from '../../config/env.js';
import type { Channel } from '../../domain/index.js';
import { createWhitelist, phoneKey } from '../whitelist.js';

function cfg(channel: Channel, whitelist: string[]): AppConfig {
  return { channel, baileys: { whitelist } } as unknown as AppConfig;
}

describe('createWhitelist — fail-closed для baileys', () => {
  it('baileys + пустой список → никого не пускаем (fail-closed)', () => {
    const wl = createWhitelist({ config: cfg('baileys', []) });
    expect(wl.isAllowed('77010000001@s.whatsapp.net')).toBe(false);
  });

  it('baileys + непустой список → только из списка', () => {
    const wl = createWhitelist({ config: cfg('baileys', ['77010000001']) });
    expect(wl.isAllowed('77010000001@s.whatsapp.net')).toBe(true);
    expect(wl.isAllowed('77019999999@s.whatsapp.net')).toBe(false);
  });

  it('whatsapp_cloud + пустой список → пускаем всех (прод, белый список — тест-фича)', () => {
    const wl = createWhitelist({ config: cfg('whatsapp_cloud', []) });
    expect(wl.isAllowed('77010000001')).toBe(true);
  });
});

describe('phoneKey', () => {
  it('сводит JID с device-id и форматированный номер к цифрам', () => {
    expect(phoneKey('77010000001:12@s.whatsapp.net')).toBe('77010000001');
    expect(phoneKey('+7 701 000 00 01')).toBe('77010000001');
  });
});
