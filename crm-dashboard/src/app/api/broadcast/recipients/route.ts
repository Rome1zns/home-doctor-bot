// Список получателей рассылки Instagram: последние (до 100) собеседники из Graph API ядра,
// с признаком окна 24ч. Без БД — чистый прокси к {CORE_ADMIN_URL}/admin/broadcast/recipients
// (ADMIN_API_KEY остаётся на сервере). Cookie-сессия — как в остальных API-роутах.

import { NextResponse, type NextRequest } from 'next/server';
import { COOKIE_NAME, verifySession } from '@/lib/session';
import { listBroadcastRecipientsOnCore } from '@/lib/coreApi';

async function isAuthed(req: NextRequest): Promise<boolean> {
  const token = req.cookies.get(COOKIE_NAME)?.value;
  const session = token ? await verifySession(token, Date.now()) : null;
  return Boolean(session);
}

export async function POST(req: NextRequest): Promise<NextResponse> {
  if (!(await isAuthed(req))) {
    return NextResponse.json({ error: 'unauthorized' }, { status: 401 });
  }
  // Партия: панель начинает с 30 и догружает ещё по 30 («Показать ещё»). Потолок держит ядро.
  let limit = 30;
  try {
    const body = (await req.json()) as { limit?: unknown };
    if (typeof body.limit === 'number' && Number.isFinite(body.limit)) limit = body.limit;
  } catch {
    // пустое тело — партия по умолчанию
  }
  const result = await listBroadcastRecipientsOnCore(limit);
  if (!result.ok) {
    return NextResponse.json({ ok: false, error: result.error }, { status: result.status });
  }
  return NextResponse.json({
    ok: true,
    total: result.total ?? 0,
    eligibleCount: result.eligibleCount ?? 0,
    skippedCount: result.skippedCount ?? 0,
    recipients: result.recipients ?? [],
  });
}
