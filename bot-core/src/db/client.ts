// OWNER: PROMPT 1 (фундамент) — ЗАМОРОЖЕНО. Не менять в промтах 2–12.
//
// Единый серверный клиент Supabase (Postgres + pgvector). Создаётся из SUPABASE_URL +
// SUPABASE_SECRET_KEY (серверный секрет, не publishable). Общий для memory/conversation/
// cart/escalation, чтобы не плодить соединения и не разносить инициализацию.
//
// ПРИМЕЧАНИЕ: клиент намеренно нетипизирован (`SupabaseClient` без generic Database).
// Сгенерированные типы БД, при необходимости, реализации применяют локально на уровне
// запросов — сигнатура этой функции остаётся замороженной.

import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import type { AppConfig } from '../config/env.js';

let cached: SupabaseClient | null = null;

/** Получить общий серверный клиент Supabase (ленивый синглтон). */
export function getSupabase(config: AppConfig): SupabaseClient {
  if (cached) return cached;
  cached = createClient(config.supabase.url, config.supabase.secretKey, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { headers: { 'x-application-name': 'domashniy-doktor-bot-core' } },
  });
  return cached;
}
