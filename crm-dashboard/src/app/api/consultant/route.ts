// Управление «активным консультантом» (номер, на который бот передаёт клиентов). Источник истины —
// singleton-таблица Supabase active_consultant (id=true). GET — текущий, POST — сохранить (upsert).
// Запись под service-role; cookie-сессия в дополнение к middleware. Бот читает эту же таблицу на
// каждой передаче → смена номера применяется без рестарта.

import { NextResponse, type NextRequest } from 'next/server';
import { COOKIE_NAME, verifySession } from '@/lib/session';
import { getSupabaseClient } from '@/lib/supabase';

const TABLE = 'active_consultant';

/**
 * Нормализовать казахстанский номер в формат WhatsApp 7XXXXXXXXXX (11 цифр, цифры без '+').
 * Принимает +7XXXXXXXXXX / 8XXXXXXXXXX / 7XXXXXXXXXX / 10 цифр (без кода страны). Иначе null.
 */
function normalizePhone(raw: string): string | null {
  let d = raw.replace(/\D/g, '');
  if (d.length === 11 && d.startsWith('8')) d = `7${d.slice(1)}`;
  if (d.length === 10) d = `7${d}`;
  return d.length === 11 && d.startsWith('7') ? d : null;
}

async function isAuthed(req: NextRequest): Promise<boolean> {
  const token = req.cookies.get(COOKIE_NAME)?.value;
  const session = token ? await verifySession(token, Date.now()) : null;
  return Boolean(session);
}

export async function GET(req: NextRequest): Promise<NextResponse> {
  if (!(await isAuthed(req))) {
    return NextResponse.json({ error: 'unauthorized' }, { status: 401 });
  }
  const sb = getSupabaseClient();
  if (!sb) {
    return NextResponse.json({ error: 'supabase_not_configured' }, { status: 503 });
  }
  const { data, error } = await sb
    .from(TABLE)
    .select('name, phone, updated_at')
    .eq('id', true)
    .maybeSingle();
  if (error) {
    console.error('[crm] не удалось прочитать консультанта:', error);
    return NextResponse.json({ error: 'read_failed' }, { status: 500 });
  }
  return NextResponse.json({ ok: true, consultant: data ?? null });
}

export async function POST(req: NextRequest): Promise<NextResponse> {
  if (!(await isAuthed(req))) {
    return NextResponse.json({ error: 'unauthorized' }, { status: 401 });
  }

  let body: { name?: unknown; phone?: unknown };
  try {
    body = (await req.json()) as typeof body;
  } catch {
    return NextResponse.json({ error: 'invalid_json' }, { status: 400 });
  }

  const phone = normalizePhone(typeof body.phone === 'string' ? body.phone : '');
  if (!phone) {
    return NextResponse.json({ error: 'invalid_phone' }, { status: 400 });
  }
  const name = typeof body.name === 'string' ? body.name.trim().slice(0, 120) : '';

  const sb = getSupabaseClient();
  if (!sb) {
    return NextResponse.json({ error: 'supabase_not_configured' }, { status: 503 });
  }

  const { error } = await sb.from(TABLE).upsert(
    { id: true, name: name || null, phone, updated_at: new Date().toISOString() },
    { onConflict: 'id' },
  );
  if (error) {
    console.error('[crm] не удалось сохранить консультанта:', error);
    return NextResponse.json({ error: 'save_failed' }, { status: 500 });
  }

  return NextResponse.json({ ok: true, phone, name: name || null });
}
