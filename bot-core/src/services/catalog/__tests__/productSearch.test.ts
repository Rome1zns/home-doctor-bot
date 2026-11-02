// OWNER: ПРОМТ (поиск товара) — юнит-тесты productSearch: чистая интерпретация результата и
// маппинг/guard RPC (на подменном supabase-клиенте, без живой БД).

import { describe, expect, it, vi } from 'vitest';

import type { AppConfig } from '../../../config/env.js';
import {
  findProductMatches,
  interpretMatches,
  type ProductMatch,
} from '../productSearch.js';

const m = (ref_key: string, name: string, score: number): ProductMatch => ({ ref_key, name, score });

describe('interpretMatches', () => {
  it('пустой результат → none без top', () => {
    const r = interpretMatches([]);
    expect(r.status).toBe('none');
    expect(r.top).toBeNull();
    expect(r.candidates).toEqual([]);
  });

  it('слабый лучший score → none (уточнить вопрос)', () => {
    const r = interpretMatches([m('a', 'A', 0.12), m('b', 'B', 0.05)]);
    expect(r.status).toBe('none');
    expect(r.top?.ref_key).toBe('a');
  });

  it('явный лидер (высокий score и отрыв) → confident, один кандидат', () => {
    const r = interpretMatches([m('a', 'A', 0.95), m('b', 'B', 0.4)]);
    expect(r.status).toBe('confident');
    expect(r.candidates).toHaveLength(1);
    expect(r.candidates[0]!.ref_key).toBe('a');
  });

  it('несколько близких по score → ambiguous со списком', () => {
    const r = interpretMatches([m('a', 'A', 1.0), m('b', 'B', 0.98), m('c', 'C', 0.3)]);
    expect(r.status).toBe('ambiguous');
    expect(r.candidates.map((x) => x.ref_key)).toEqual(['a', 'b']); // c вне зазора
  });

  it('один сильный матч без второго → confident', () => {
    const r = interpretMatches([m('a', 'A', 0.9)]);
    expect(r.status).toBe('confident');
  });

  it('сортирует по убыванию score независимо от входного порядка', () => {
    const r = interpretMatches([m('low', 'L', 0.3), m('hi', 'H', 0.95)]);
    expect(r.top?.ref_key).toBe('hi');
  });
});

describe('findProductMatches', () => {
  const cfg = {} as AppConfig;

  it('пустой/пробельный запрос → [] без обращения к БД', async () => {
    const rpc = vi.fn();
    const supabase = { rpc } as never;
    expect(await findProductMatches({ config: cfg, supabase }, '   ')).toEqual([]);
    expect(rpc).not.toHaveBeenCalled();
  });

  it('маппит строки RPC в ProductMatch (числовой score) и зовёт RPC с нормированным limit', async () => {
    const rpc = vi.fn().mockResolvedValue({
      data: [{ ref_key: 'g1', name: 'Тонометр X', score: '0.8' }],
      error: null,
    });
    const supabase = { rpc } as never;
    const res = await findProductMatches({ config: cfg, supabase }, 'тонометр', 5);
    expect(res).toEqual([{ ref_key: 'g1', name: 'Тонометр X', score: 0.8 }]);
    expect(rpc).toHaveBeenCalledWith('find_product_matches', { q: 'тонометр', match_limit: 5 });
  });

  it('ошибка RPC → throw', async () => {
    const rpc = vi.fn().mockResolvedValue({ data: null, error: { message: 'boom' } });
    const supabase = { rpc } as never;
    await expect(findProductMatches({ config: cfg, supabase }, 'грелка')).rejects.toThrow(/boom/);
  });
});
