// Серверный прокси кнопки «Закрыть диалог». Форвардит на admin-эндпоинт ядра (PROMPT 2),
// которое ставит status='closed' и снимает активную эскалацию. ADMIN_API_KEY — на сервере.

import { NextResponse, type NextRequest } from 'next/server';
import { COOKIE_NAME, verifySession } from '@/lib/session';
import { closeConversationOnCore } from '@/lib/coreApi';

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

  const result = await closeConversationOnCore(id);
  return NextResponse.json(
    result.ok ? { ok: true, conversationId: result.conversationId } : { ok: false, error: result.error },
    { status: result.ok ? 200 : result.status },
  );
}
