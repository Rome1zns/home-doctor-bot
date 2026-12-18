// Глобальная кнопка «бот во всех чатах». Пишет conversations.bot_enabled НАПРЯМУЮ в Supabase
// (CRM на Cloudflare не достучаться до admin-сервера ядра на VPS). Бот читает флаг из Supabase
// перед ответом — выключение во всех диалогах соблюдается. См. lib/botState.

import { NextResponse, type NextRequest } from 'next/server';
import { setAllBotEnabledInStore } from '@/lib/botState';
import { COOKIE_NAME, type SessionPayload, verifySession } from '@/lib/session';

async function requireSession(req: NextRequest): Promise<SessionPayload | null> {
  const token = req.cookies.get(COOKIE_NAME)?.value;
  return token ? verifySession(token, Date.now()) : null;
}

async function handlePatch(req: NextRequest): Promise<NextResponse> {
  // Защита (в дополнение к middleware).
  const session = await requireSession(req);
  if (!session) {
    return NextResponse.json({ error: 'unauthorized' }, { status: 401 });
  }

  let enabled: unknown;
  try {
    const body = (await req.json()) as { enabled?: unknown };
    enabled = body.enabled;
  } catch {
    return NextResponse.json({ error: 'invalid_json' }, { status: 400 });
  }
  if (typeof enabled !== 'boolean') {
    return NextResponse.json({ error: 'enabled_must_be_boolean' }, { status: 400 });
  }

  const result = await setAllBotEnabledInStore(enabled, session.sub);
  return NextResponse.json(
    result.ok
      ? { ok: true, enabled: result.enabled, updated: result.updated }
      : { ok: false, error: result.error },
    { status: result.ok ? 200 : result.status },
  );
}

export const PATCH = handlePatch;
export const POST = handlePatch;
