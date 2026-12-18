// Кнопка вкл/выкл бота по диалогу. Пишет conversations.bot_enabled НАПРЯМУЮ в Supabase
// (CRM на Cloudflare не достучаться до admin-сервера ядра на VPS). Бот читает флаг из Supabase
// перед ответом — выключение соблюдается. См. lib/botState.

import { NextResponse, type NextRequest } from 'next/server';
import { getBotEnabledFromStore, setBotEnabledInStore } from '@/lib/botState';
import { COOKIE_NAME, type SessionPayload, verifySession } from '@/lib/session';

async function requireSession(req: NextRequest): Promise<SessionPayload | null> {
  const token = req.cookies.get(COOKIE_NAME)?.value;
  return token ? verifySession(token, Date.now()) : null;
}

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
): Promise<NextResponse> {
  // Защита (в дополнение к middleware).
  const session = await requireSession(req);
  if (!session) {
    return NextResponse.json({ error: 'unauthorized' }, { status: 401 });
  }

  const { id } = await params;
  if (!id) {
    return NextResponse.json({ error: 'missing_conversation_id' }, { status: 400 });
  }

  const result = await getBotEnabledFromStore(id);
  return NextResponse.json(
    result.ok
      ? { ok: true, conversationId: result.conversationId, enabled: result.enabled }
      : { ok: false, error: result.error },
    { status: result.ok ? 200 : result.status },
  );
}

async function handlePatch(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
): Promise<NextResponse> {
  // Защита (в дополнение к middleware).
  const session = await requireSession(req);
  if (!session) {
    return NextResponse.json({ error: 'unauthorized' }, { status: 401 });
  }

  const { id } = await params;
  if (!id) {
    return NextResponse.json({ error: 'missing_conversation_id' }, { status: 400 });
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

  const result = await setBotEnabledInStore(id, enabled, session.sub);
  return NextResponse.json(
    result.ok
      ? {
          ok: true,
          conversationId: result.conversationId,
          enabled: result.enabled,
          oldEnabled: result.oldEnabled,
          auditRecorded: result.auditRecorded,
        }
      : { ok: false, error: result.error },
    { status: result.ok ? 200 : result.status },
  );
}

export const PATCH = handlePatch;
export const POST = handlePatch;
