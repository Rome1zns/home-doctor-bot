// SSE-мост переписки одного диалога. Сервер на service-role подписывается на Supabase
// Realtime (messages + состояние conversations/escalations по conversation_id) и стримит
// события в браузер. Ключ Supabase остаётся на сервере; доступ закрыт той же cookie-сессией,
// что и весь дашборд.
//
// Требуется однократный провижининг публикации (см. README): messages/conversations/escalations
// в supabase_realtime.
// Сервис-роль обходит RLS, поэтому realtime работает без политик.

import type { NextRequest } from 'next/server';
import type { RealtimeChannel } from '@supabase/supabase-js';
import { COOKIE_NAME, verifySession } from '@/lib/session';
import { getSupabaseClient } from '@/lib/supabase';

export const runtime = 'nodejs'; // нужен серверный realtime-сокет + секретный ключ
export const dynamic = 'force-dynamic';
export const maxDuration = 60; // Vercel рвёт долгие соединения — клиент авто-переподключается

function sseHeaders(): HeadersInit {
  return {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-store, no-transform',
    connection: 'keep-alive',
  };
}

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  const token = req.cookies.get(COOKIE_NAME)?.value;
  const session = token ? await verifySession(token, Date.now()) : null;
  if (!session) return new Response('unauthorized', { status: 401 });

  const { id } = await params;
  const sb = getSupabaseClient();
  if (!sb) {
    // Supabase не настроен (демо-режим): отдаём пустой поток, клиент уйдёт в поллинг.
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

      send('ready', { id });
      channel = sb
        .channel(`crm-thread-${id}`)
        .on(
          'postgres_changes',
          { event: 'INSERT', schema: 'public', table: 'messages', filter: `conversation_id=eq.${id}` },
          (payload) => send('message', payload.new),
        )
        .on(
          'postgres_changes',
          { event: 'UPDATE', schema: 'public', table: 'conversations', filter: `id=eq.${id}` },
          (payload) => send('conversation', payload.new),
        )
        .on(
          'postgres_changes',
          { event: '*', schema: 'public', table: 'escalations', filter: `conversation_id=eq.${id}` },
          (payload) => send('escalation', payload.new ?? payload.old ?? {}),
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
