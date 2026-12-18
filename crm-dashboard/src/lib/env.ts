// Доступ к серверному окружению. НЕ импортировать в client-компонентах:
// здесь читаются секреты (ключи Supabase, ADMIN_API_KEY, пароль входа).
// Все значения берутся из process.env (Vercel/локальный .env.local).

function guardServer(): void {
  if (typeof window !== 'undefined') {
    throw new Error('lib/env доступен только на сервере (секреты в браузер не отдаём)');
  }
}

function read(name: string): string | undefined {
  const value = process.env[name];
  return value && value.length > 0 ? value : undefined;
}

// ── Supabase (чтение метрик; серверно) ──────────────────────────────────────
export function supabaseUrl(): string | undefined {
  guardServer();
  return read('SUPABASE_URL') ?? read('NEXT_PUBLIC_SUPABASE_URL');
}

export function supabaseKey(): string | undefined {
  guardServer();
  // Приоритет — серверный секрет; затем публичные варианты (с RLS).
  return (
    read('SUPABASE_SECRET_KEY') ??
    read('SUPABASE_SERVICE_ROLE_KEY') ??
    read('SUPABASE_PUBLISHABLE_KEY') ??
    read('NEXT_PUBLIC_SUPABASE_ANON_KEY')
  );
}

export function isSupabaseConfigured(): boolean {
  return Boolean(supabaseUrl() && supabaseKey());
}

// ── Ядро бота: эндпоинт вкл/выкл бота ───────────────────────────────────────
export function coreAdminUrl(): string | undefined {
  guardServer();
  return read('CORE_ADMIN_URL');
}

export function adminApiKey(): string | undefined {
  guardServer();
  return read('ADMIN_API_KEY');
}

export function isCoreConfigured(): boolean {
  return Boolean(coreAdminUrl() && adminApiKey());
}

// ── Рассылка Instagram: выделенная пара к cf-worker (/admin/broadcast/*) ─────
// Легаси CORE_ADMIN_URL прод-панели указывает на мёртвый URL (кнопки бота давно ходят в Supabase
// напрямую), поэтому у рассылки своя пара секретов; при их отсутствии — фолбэк на легаси.
export function broadcastAdminUrl(): string | undefined {
  guardServer();
  return read('BROADCAST_ADMIN_URL') ?? coreAdminUrl();
}

export function broadcastAdminKey(): string | undefined {
  guardServer();
  return read('BROADCAST_ADMIN_KEY') ?? adminApiKey();
}

// ── Вход в дашборд ──────────────────────────────────────────────────────────
export function crmAdminEmail(): string | undefined {
  guardServer();
  return read('CRM_ADMIN_EMAIL');
}

export function crmAdminPassword(): string | undefined {
  guardServer();
  return read('CRM_ADMIN_PASSWORD');
}

export function isAuthConfigured(): boolean {
  return Boolean(crmAdminEmail() && crmAdminPassword() && read('CRM_SESSION_SECRET'));
}

// ── Прочее ──────────────────────────────────────────────────────────────────
export function timezone(): string {
  return read('CRM_TIMEZONE') ?? 'Asia/Almaty';
}

// ── Instagram Messaging (Meta) — серверные секреты (в браузер не отдаём) ─────
// Verify Token — общий хендшейк (мы задаём это же значение в Meta). App Secret —
// для проверки подписи X-Hub-Signature-256. Access Token — long-lived IG-токен для отправки.
export function igVerifyToken(): string | undefined {
  guardServer();
  return read('IG_VERIFY_TOKEN');
}

export function igAppSecret(): string | undefined {
  guardServer();
  return read('IG_APP_SECRET');
}

export function igAccessToken(): string | undefined {
  guardServer();
  return read('IG_ACCESS_TOKEN');
}

/** ID Instagram-аккаунта для эндпоинта отправки /{ig-id}/messages. По умолчанию 'me'. */
export function igAccountId(): string {
  guardServer();
  return read('IG_ACCOUNT_ID') ?? 'me';
}
