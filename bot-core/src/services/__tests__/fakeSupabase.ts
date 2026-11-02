// Тест-хелпер (НЕ тест-файл): минимальный in-memory Supabase для нескольких таблиц с реальной
// фильтрацией/сортировкой. Покрывает подмножество PostgREST, используемое сервисами P5/P7:
// select/insert/update/upsert/delete + eq/gt/is/order/limit/single/maybeSingle/await(then).

import type { SupabaseClient } from '@supabase/supabase-js';

export type Row = Record<string, unknown>;
export type Tables = Record<string, Row[]>;

interface QueryResult {
  data: unknown;
  error: { message: string } | null;
}

export interface FakeSupabase {
  client: SupabaseClient;
  tables: Tables;
  setErrorMode(on: boolean): void;
}

const EPOCH = 1700000000000;

/** Создать in-memory Supabase. seed — стартовые строки по таблицам (копируются). */
export function createFakeSupabase(seed: Tables = {}): FakeSupabase {
  const tables: Tables = {};
  for (const [name, rows] of Object.entries(seed)) {
    tables[name] = rows.map((row) => ({ ...row }));
  }
  let seq = 0;
  let errorMode = false;
  const dbError = (): QueryResult => ({ data: null, error: { message: 'fake db error' } });

  function tableRows(name: string): Row[] {
    tables[name] ??= [];
    return tables[name];
  }

  function makeBuilder(name: string) {
    let op: 'select' | 'insert' | 'update' | 'upsert' | 'delete' = 'select';
    let values: Row = {};
    let onConflict: string[] = [];
    const filters: Array<(row: Row) => boolean> = [];
    let orderCol: string | null = null;
    let descending = false;
    let max: number | undefined;

    const matched = (): Row[] => {
      const rows = tableRows(name);
      let out = rows.filter((row) => filters.every((f) => f(row)));
      if (orderCol) {
        const col = orderCol;
        out = [...out].sort((a, b) => {
          const av = a[col];
          const bv = b[col];
          let cmp: number;
          if (typeof av === 'number' && typeof bv === 'number') cmp = av - bv;
          else cmp = String(av).localeCompare(String(bv));
          return descending ? -cmp : cmp;
        });
      }
      return max === undefined ? out : out.slice(0, max);
    };

    const insertRow = (input: Row): Row => {
      seq += 1;
      const row: Row = {
        id: input['id'] ?? `${name}-${seq}`,
        created_at: input['created_at'] ?? new Date(EPOCH + seq * 1000).toISOString(),
        ...input,
      };
      tableRows(name).push(row);
      return row;
    };

    const execute = (): Row[] => {
      if (op === 'insert') return [insertRow(values)];
      if (op === 'upsert') {
        const existing = tableRows(name).find((row) =>
          onConflict.every((col) => row[col] === values[col]),
        );
        if (existing) {
          Object.assign(existing, values);
          return [existing];
        }
        return [insertRow(values)];
      }
      if (op === 'update') {
        const target = matched();
        for (const row of target) Object.assign(row, values);
        return target;
      }
      if (op === 'delete') {
        const target = matched();
        const rows = tableRows(name);
        for (const row of target) {
          const idx = rows.indexOf(row);
          if (idx >= 0) rows.splice(idx, 1);
        }
        return target;
      }
      return matched();
    };

    const builder = {
      select() {
        return builder;
      },
      insert(v: Row) {
        op = 'insert';
        values = v;
        return builder;
      },
      update(v: Row) {
        op = 'update';
        values = v;
        return builder;
      },
      upsert(v: Row, opts?: { onConflict?: string }) {
        op = 'upsert';
        values = v;
        onConflict = opts?.onConflict ? opts.onConflict.split(',').map((c) => c.trim()) : [];
        return builder;
      },
      delete() {
        op = 'delete';
        return builder;
      },
      eq(col: string, val: unknown) {
        filters.push((row) => row[col] === val);
        return builder;
      },
      gt(col: string, val: unknown) {
        filters.push((row) => String(row[col]) > String(val));
        return builder;
      },
      is(col: string, val: unknown) {
        filters.push((row) => row[col] === val);
        return builder;
      },
      order(col: string, opts?: { ascending?: boolean }) {
        orderCol = col;
        descending = opts?.ascending === false;
        return builder;
      },
      limit(n: number) {
        max = n;
        return builder;
      },
      single(): Promise<QueryResult> {
        if (errorMode) return Promise.resolve(dbError());
        const found = execute()[0];
        return Promise.resolve(
          found ? { data: found, error: null } : { data: null, error: { message: 'no rows' } },
        );
      },
      maybeSingle(): Promise<QueryResult> {
        if (errorMode) return Promise.resolve(dbError());
        return Promise.resolve({ data: execute()[0] ?? null, error: null });
      },
      then<R>(
        onFulfilled: (value: QueryResult) => R,
        onRejected?: (reason: unknown) => R,
      ): Promise<R> {
        const result = errorMode ? dbError() : { data: execute(), error: null };
        return Promise.resolve(result).then(onFulfilled, onRejected);
      },
    };
    return builder;
  }

  const client = { from: (name: string) => makeBuilder(name) } as unknown as SupabaseClient;
  return {
    client,
    tables,
    setErrorMode: (on: boolean) => {
      errorMode = on;
    },
  };
}
