import { describe, expect, it } from 'vitest';
import {
  enabledAtMs,
  isBeforeEnableByTimestamp,
  isBeforeEnableByCreatedAt,
} from '../watermark.js';

const ENABLED_AT = '2026-06-22T10:00:00.000Z';
const WM = Date.parse(ENABLED_AT); // 1.78e12 ms

describe('enabledAtMs', () => {
  it('парсит ISO в epoch ms', () => {
    expect(enabledAtMs(ENABLED_AT)).toBe(WM);
  });
  it('null/пусто/мусор → null (ограничения нет)', () => {
    expect(enabledAtMs(null)).toBeNull();
    expect(enabledAtMs(undefined)).toBeNull();
    expect(enabledAtMs('')).toBeNull();
    expect(enabledAtMs('не-дата')).toBeNull();
  });
});

describe('isBeforeEnableByTimestamp (транспортная метка, epoch ms)', () => {
  it('нет watermark → никогда не блокируем', () => {
    expect(isBeforeEnableByTimestamp(WM - 60_000, null)).toBe(false);
  });
  it('сообщение ДО включения (ms) → блокируем', () => {
    expect(isBeforeEnableByTimestamp(WM - 1, WM)).toBe(true);
    expect(isBeforeEnableByTimestamp(WM - 5 * 60_000, WM)).toBe(true);
  });
  it('сообщение в момент включения (==) → блокируем (отвечаем только строго после)', () => {
    expect(isBeforeEnableByTimestamp(WM, WM)).toBe(true);
  });
  it('сообщение ПОСЛЕ включения → отвечаем', () => {
    expect(isBeforeEnableByTimestamp(WM + 1, WM)).toBe(false);
    expect(isBeforeEnableByTimestamp(WM + 60_000, WM)).toBe(false);
  });
  it('метка не похожа на epoch-ms (секунды/0) → fail-open (не блокируем)', () => {
    expect(isBeforeEnableByTimestamp(Math.floor(WM / 1000), WM)).toBe(false); // секунды
    expect(isBeforeEnableByTimestamp(0, WM)).toBe(false);
    expect(isBeforeEnableByTimestamp(Number.NaN, WM)).toBe(false);
  });
});

describe('isBeforeEnableByCreatedAt (DB created_at, ISO)', () => {
  it('нет watermark → никогда не блокируем', () => {
    expect(isBeforeEnableByCreatedAt('2026-06-22T09:00:00.000Z', null)).toBe(false);
  });
  it('запись ДО/в момент включения → блокируем', () => {
    expect(isBeforeEnableByCreatedAt('2026-06-22T09:59:59.000Z', WM)).toBe(true);
    expect(isBeforeEnableByCreatedAt(ENABLED_AT, WM)).toBe(true);
  });
  it('запись ПОСЛЕ включения → отвечаем', () => {
    expect(isBeforeEnableByCreatedAt('2026-06-22T10:00:01.000Z', WM)).toBe(false);
  });
  it('невалидный ISO → не блокируем (fail-open)', () => {
    expect(isBeforeEnableByCreatedAt('мусор', WM)).toBe(false);
  });
});
