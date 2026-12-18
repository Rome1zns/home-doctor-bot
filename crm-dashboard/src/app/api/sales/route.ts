// Ручная фиксация продаж за день: upsert в sales_daily (одна запись на консультанта+дату —
// повторная отправка за ту же дату = «правка»/перезапись). Запись прямо в Supabase под
// service-role; cookie-защита в дополнение к middleware. Роль валидатора — отсекаем мусор.

import { NextResponse, type NextRequest } from 'next/server';
import { COOKIE_NAME, verifySession } from '@/lib/session';
import { getSupabaseClient } from '@/lib/supabase';
import { DEFAULT_CONSULTANT_ID } from '@/lib/types';

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Целое ≥ 0 или null (для нечисла/отрицательного/дробного). Принимает строку или число. */
function asNonNegInt(value: unknown): number | null {
  const n = typeof value === 'string' ? Number(value.trim()) : value;
  return typeof n === 'number' && Number.isInteger(n) && n >= 0 ? n : null;
}

export async function POST(req: NextRequest): Promise<NextResponse> {
  // Защита (в дополнение к middleware).
  const token = req.cookies.get(COOKIE_NAME)?.value;
  const session = token ? await verifySession(token, Date.now()) : null;
  if (!session) {
    return NextResponse.json({ error: 'unauthorized' }, { status: 401 });
  }

  let body: { date?: unknown; sales_count?: unknown; amount_tenge?: unknown };
  try {
    body = (await req.json()) as typeof body;
  } catch {
    return NextResponse.json({ error: 'invalid_json' }, { status: 400 });
  }

  const date = typeof body.date === 'string' ? body.date.trim() : '';
  if (!DATE_RE.test(date) || Number.isNaN(Date.parse(date))) {
    return NextResponse.json({ error: 'invalid_date' }, { status: 400 });
  }

  const salesCount = asNonNegInt(body.sales_count);
  if (salesCount === null) {
    return NextResponse.json({ error: 'invalid_sales_count' }, { status: 400 });
  }

  // Сумма опциональна: пусто/null → без суммы; иначе целое ≥ 0.
  let amount: number | null = null;
  const rawAmount = body.amount_tenge;
  const amountOmitted =
    rawAmount === null ||
    rawAmount === undefined ||
    (typeof rawAmount === 'string' && rawAmount.trim() === '');
  if (!amountOmitted) {
    amount = asNonNegInt(rawAmount);
    if (amount === null) {
      return NextResponse.json({ error: 'invalid_amount' }, { status: 400 });
    }
  }

  const sb = getSupabaseClient();
  if (!sb) {
    return NextResponse.json({ error: 'supabase_not_configured' }, { status: 503 });
  }

  // created_at НЕ передаём — на insert ставится default, на update сохраняется прежний.
  const { error } = await sb.from('sales_daily').upsert(
    {
      consultant_id: DEFAULT_CONSULTANT_ID,
      date,
      sales_count: salesCount,
      amount_tenge: amount,
      channel: 'whatsapp',
      updated_at: new Date().toISOString(),
    },
    { onConflict: 'consultant_id,date' },
  );
  if (error) {
    console.error('[crm] не удалось сохранить продажи:', error);
    return NextResponse.json({ error: 'save_failed' }, { status: 500 });
  }

  return NextResponse.json({ ok: true, date, sales_count: salesCount, amount_tenge: amount });
}
