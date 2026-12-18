// Серверный клиент Supabase для чтения метрик. Создаётся лениво и только на сервере.
// Ключ (серверный секрет или публичный с RLS) берётся из env и в браузер не уходит.

import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { supabaseKey, supabaseUrl } from './env';

let cached: SupabaseClient | null | undefined;

export function getSupabaseClient(): SupabaseClient | null {
  if (cached !== undefined) return cached;
  const url = supabaseUrl();
  const key = supabaseKey();
  if (!url || !key) {
    cached = null;
    return cached;
  }
  cached = createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { headers: { 'x-application-name': 'dd-crm-dashboard' } },
  });
  return cached;
}
