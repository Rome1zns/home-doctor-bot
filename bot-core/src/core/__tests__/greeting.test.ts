// Тесты модуля приветствия (core/greeting.ts): дословность скриптов, выбор по языку и правило
// 24 часов (shouldGreet) — первый контакт или > 24 ч с последнего сообщения клиента, с fail-safe
// на ошибке/недоступности БД.

import { describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { GREETING_GAP_MS, GREETING_KZ, GREETING_RU, buildGreeting, shouldGreet } from '../greeting.js';

/**
 * Мини-билдер Supabase для shouldGreet: from('messages').select('created_at').eq(..).eq(..)
 * .order(..).limit(1).maybeSingle() → {data,error}. Все промежуточные звенья возвращают сам билдер.
 */
function dbReturning(result: {
  data: { created_at: string } | null;
  error: { message: string } | null;
}): SupabaseClient {
  const builder = {
    select: vi.fn(() => builder),
    eq: vi.fn(() => builder),
    order: vi.fn(() => builder),
    limit: vi.fn(() => builder),
    maybeSingle: vi.fn(() => Promise.resolve(result)),
  };
  return { from: vi.fn(() => builder) } as unknown as SupabaseClient;
}

const CONV = '22222222-2222-2222-2222-222222222222';
const NOW = 1_700_000_000_000; // фиксированный «сейчас» для детерминизма

describe('greeting — дословные скрипты', () => {
  it('RU-скрипт совпадает дословно (как прислан владельцем)', () => {
    expect(GREETING_RU).toBe('Здравствуйте, меня зовут Айгуль, я ИИ чат-бот. Чем могу помочь?');
  });

  it('KZ-скрипт совпадает дословно (включая казахоспецифичные буквы)', () => {
    expect(GREETING_KZ).toBe(
      'Қайырлы күн, менің атым Айгүл, мен ЖИ чат-ботпын. Қандай көмек керек?',
    );
  });

  it('скрипты не содержат табу-слово «менеджер»', () => {
    expect(GREETING_KZ.toLowerCase()).not.toContain('менеджер');
    expect(GREETING_RU.toLowerCase()).not.toContain('менеджер');
  });
});

describe('buildGreeting — выбор по языку', () => {
  it('kz → KZ-скрипт', () => {
    expect(buildGreeting('kz')).toBe(GREETING_KZ);
  });

  it('ru → RU-скрипт', () => {
    expect(buildGreeting('ru')).toBe(GREETING_RU);
  });

  it('unknown → RU-скрипт (фолбэк по умолчанию русский)', () => {
    expect(buildGreeting('unknown')).toBe(GREETING_RU);
  });
});

describe('shouldGreet — правило 24 часов', () => {
  it('нет сообщений клиента → true (первый контакт)', async () => {
    await expect(shouldGreet(dbReturning({ data: null, error: null }), CONV, NOW)).resolves.toBe(true);
  });

  it('последнее сообщение клиента > 24 ч назад → true', async () => {
    const old = new Date(NOW - GREETING_GAP_MS - 60_000).toISOString();
    await expect(
      shouldGreet(dbReturning({ data: { created_at: old }, error: null }), CONV, NOW),
    ).resolves.toBe(true);
  });

  it('последнее сообщение клиента ровно 24 ч назад → false (нужно строго больше)', async () => {
    const exactly = new Date(NOW - GREETING_GAP_MS).toISOString();
    await expect(
      shouldGreet(dbReturning({ data: { created_at: exactly }, error: null }), CONV, NOW),
    ).resolves.toBe(false);
  });

  it('последнее сообщение клиента < 24 ч назад → false (активный диалог)', async () => {
    const recent = new Date(NOW - 60_000).toISOString();
    await expect(
      shouldGreet(dbReturning({ data: { created_at: recent }, error: null }), CONV, NOW),
    ).resolves.toBe(false);
  });

  it('ошибка запроса → false (fail-safe: двойное приветствие хуже отсутствующего)', async () => {
    await expect(
      shouldGreet(dbReturning({ data: null, error: { message: 'db down' } }), CONV, NOW),
    ).resolves.toBe(false);
  });

  it('неразбираемая метка времени → false (fail-safe)', async () => {
    await expect(
      shouldGreet(dbReturning({ data: { created_at: 'не-дата' }, error: null }), CONV, NOW),
    ).resolves.toBe(false);
  });

  it('недоступный клиент (бросает) → false (fail-safe)', async () => {
    const broken = { from: () => { throw new Error('no db'); } } as unknown as SupabaseClient;
    await expect(shouldGreet(broken, CONV, NOW)).resolves.toBe(false);
  });
});
