// Отправка ОДНОГО сообщения рассылки Instagram: прокси к {CORE_ADMIN_URL}/admin/broadcast/send.
// Темп рассылки (паузы между получателями — защита от лимитов Meta) держит клиентская форма,
// поэтому здесь ровно одна отправка на запрос. Ничего не сохраняем (без БД).

import { NextResponse, type NextRequest } from 'next/server';
import { COOKIE_NAME, verifySession } from '@/lib/session';
import { sendBroadcastMessageOnCore } from '@/lib/coreApi';

async function isAuthed(req: NextRequest): Promise<boolean> {
  const token = req.cookies.get(COOKIE_NAME)?.value;
  const session = token ? await verifySession(token, Date.now()) : null;
  return Boolean(session);
}

export async function POST(req: NextRequest): Promise<NextResponse> {
  if (!(await isAuthed(req))) {
    return NextResponse.json({ error: 'unauthorized' }, { status: 401 });
  }

  let body: { igsid?: unknown; text?: unknown };
  try {
    body = (await req.json()) as typeof body;
  } catch {
    return NextResponse.json({ error: 'invalid_json' }, { status: 400 });
  }
  const igsid = typeof body.igsid === 'string' ? body.igsid.trim() : '';
  const text = typeof body.text === 'string' ? body.text.trim() : '';
  if (!igsid || !text) {
    return NextResponse.json({ error: 'igsid_and_text_required' }, { status: 400 });
  }

  const result = await sendBroadcastMessageOnCore(igsid, text);
  if (!result.ok) {
    return NextResponse.json(
      { ok: false, outsideWindow: result.outsideWindow ?? false, error: result.error },
      { status: result.status },
    );
  }
  return NextResponse.json({ ok: true });
}
