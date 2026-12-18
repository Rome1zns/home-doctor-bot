// SSE-мост списка диалогов. Сервер на service-role подписывается на Supabase Realtime
// (любые изменения conversations и escalations) и шлёт в браузер «нудж» — клиент по нему
// делает router.refresh() и пересобирает/пересортировывает список. Ключ Supabase на сервере.
//
// Провижининг (см. README): conversations (+ escalations, опционально) в supabase_realtime.

import type { NextRequest } from 'next/server';
import type { RealtimeChannel } from '@supabase/supabase-js';
import { COOKIE_NAME, verifySession } from '@/lib/session';
import { getSupabaseClient } from '@/lib/supabase';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

function sseHeaders(): HeadersInit {
  return {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-store, no-transform',
    connection: 'keep-alive',
  };
}

export async function GET(req: NextRequest): Promise<Response> {
  const token = req.cookies.get(COOKIE_NAME)?.value;
  const session = token ? await verifySession(token, Date.now()) : null;
  if (!session) return new Response('unauthorized', { status: 401 });

  const sb = getSupabaseClient();
  if (!sb) {
    return new Response(`event: nostream\ndata: {}\n\n`, { headers: sseHeaders() });
  }

  const encoder = new TextEncoder();
  let channel: RealtimeChannel | null = null;
  let heartbeat: ReturnType<typeof setInterval> | null = null;
  let closed = false;

  const stream = new ReadableStream({
    start(controller) {
      const safeEnqueue = (chunk: string): void => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(chunk));
        } catch {
          closed = true;
        }
      };
      const send = (event: string, data: unknown): void =>
        safeEnqueue(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

      send('ready', {});
      channel = sb
        .channel('crm-conversations')
        .on('postgres_changes', { event: '*', schema: 'public', table: 'conversations' }, () =>
          send('conversation', {}),
        )
        .on('postgres_changes', { event: '*', schema: 'public', table: 'escalations' }, () =>
          send('escalation', {}),
        )
        .subscribe();

      heartbeat = setInterval(() => safeEnqueue(`: ping\n\n`), 25_000);
    },
    cancel() {
      closed = true;
      if (heartbeat) clearInterval(heartbeat);
      if (channel) void sb.removeChannel(channel);
    },
  });

  return new Response(stream, { headers: sseHeaders() });
}
