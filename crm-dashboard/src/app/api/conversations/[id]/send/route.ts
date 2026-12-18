// Серверный прокси ответа менеджера. Держит ADMIN_API_KEY на сервере и форвардит на
// admin-эндпоинт ядра (PROMPT 2), которое доставляет текст в канал и пишет messages
// (sender=manager). Браузер ключа не видит.

import { NextResponse, type NextRequest } from 'next/server';
import { COOKIE_NAME, verifySession } from '@/lib/session';
import { sendManagerMessageOnCore } from '@/lib/coreApi';

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
): Promise<NextResponse> {
  // Защита (в дополнение к middleware).
  const token = req.cookies.get(COOKIE_NAME)?.value;
  const session = token ? await verifySession(token, Date.now()) : null;
  if (!session) {
    return NextResponse.json({ error: 'unauthorized' }, { status: 401 });
  }

  const { id } = await params;
  if (!id) {
    return NextResponse.json({ error: 'missing_conversation_id' }, { status: 400 });
  }

  let text: unknown;
  try {
    const body = (await req.json()) as { text?: unknown };
    text = body.text;
  } catch {
    return NextResponse.json({ error: 'invalid_json' }, { status: 400 });
  }
  if (typeof text !== 'string' || text.trim().length === 0) {
    return NextResponse.json({ error: 'text_must_be_nonempty_string' }, { status: 400 });
  }

  const result = await sendManagerMessageOnCore(id, text.trim());
  return NextResponse.json(
    result.ok ? { ok: true, conversationId: result.conversationId } : { ok: false, error: result.error },
    { status: result.ok ? 200 : result.status },
  );
}
