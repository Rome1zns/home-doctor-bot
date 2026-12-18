'use client';

import MessageThread from './MessageThread';
import { useStreamRefresh } from './useStreamRefresh';
import type { MessageRow } from '@/lib/types';

// Стабильная ссылка на список событий (иначе useStreamRefresh пересоздаёт подключение).
const THREAD_EVENTS = ['message', 'conversation', 'escalation'] as const;

// Тонкая клиентская обёртка: рендерит SSR-снапшот переписки и подписывается на realtime —
// на новое сообщение/смену статуса диалога делает router.refresh(), и сервер отдаёт свежий тред.
export default function MessageThreadLive({
  conversationId,
  messages,
  timeZone,
}: {
  conversationId: string;
  messages: MessageRow[];
  timeZone: string;
}) {
  useStreamRefresh(`/api/conversations/${encodeURIComponent(conversationId)}/stream`, THREAD_EVENTS);
  return <MessageThread messages={messages} timeZone={timeZone} />;
}
