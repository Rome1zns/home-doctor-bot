// OWNER: PROMPT 1 (фундамент). Дымовой тест замороженных контрактов и инфраструктуры.
// Промты 2–12 добавляют свои тесты в своих модулях, этот не трогают.

import { describe, expect, it } from 'vitest';
import {
  CHANNELS,
  EVENT_TYPES,
  MESSAGE_KINDS,
  TOOL_NAMES,
  type ToolName,
} from '../domain/index.js';
import { createLogger } from '../config/logger.js';
import { NotImplementedError, notImplemented } from '../util/errors.js';

describe('контракт инструментов', () => {
  it('содержит ровно 9 канонических имён (ARCHITECTURE §4)', () => {
    expect(TOOL_NAMES).toHaveLength(9);
  });

  it('включает все инструменты из ТЗ/архитектуры', () => {
    const expected: ToolName[] = [
      'knowledge_search',
      'check_availability',
      'find_analog',
      'cart_add',
      'cart_view',
      'cart_update',
      'build_order_summary',
      'save_client_info',
      'escalate_to_manager',
    ];
    expect([...TOOL_NAMES].sort()).toEqual([...expected].sort());
  });
});

describe('доменные перечисления', () => {
  it('каналы соответствуют переменной CHANNEL', () => {
    expect(CHANNELS).toEqual(['baileys', 'whatsapp_cloud', 'instagram']);
  });

  it('типы сообщений покрывают мультимодальность (TZ §8.3, §8.4)', () => {
    expect(MESSAGE_KINDS).toEqual(['text', 'voice', 'sticker', 'gif', 'image']);
  });

  it('воронка содержит ключевые точки для CRM', () => {
    expect(EVENT_TYPES).toContain('conversation_started');
    expect(EVENT_TYPES).toContain('escalated');
    expect(EVENT_TYPES).toContain('sale_confirmed');
  });
});

describe('структурный логгер', () => {
  it('пишет одну JSON-строку с уровнем, временем и сообщением', () => {
    const lines: string[] = [];
    const logger = createLogger({ level: 'debug', sink: (line) => lines.push(line) });
    logger.info('тест', { foo: 'bar' });

    expect(lines).toHaveLength(1);
    const record = JSON.parse(lines[0] as string) as Record<string, unknown>;
    expect(record['level']).toBe('info');
    expect(record['msg']).toBe('тест');
    expect(record['foo']).toBe('bar');
    expect(typeof record['time']).toBe('string');
  });

  it('дочерний логгер наследует привязки', () => {
    const lines: string[] = [];
    const logger = createLogger({ sink: (line) => lines.push(line) }).child({ conv: 'c1' });
    logger.warn('hi');
    const record = JSON.parse(lines[0] as string) as Record<string, unknown>;
    expect(record['conv']).toBe('c1');
  });

  it('уровень ниже порога не пишется', () => {
    const lines: string[] = [];
    const logger = createLogger({ level: 'warn', sink: (line) => lines.push(line) });
    logger.debug('тихо');
    expect(lines).toHaveLength(0);
  });
});

describe('маркер нереализованного стаба', () => {
  it('бросает NotImplementedError с кодом NOT_IMPLEMENTED', () => {
    expect(() => notImplemented('foo')).toThrow(NotImplementedError);
    try {
      notImplemented('bar');
    } catch (error) {
      expect((error as NotImplementedError).code).toBe('NOT_IMPLEMENTED');
      expect((error as Error).message).toContain('bar');
    }
  });
});
