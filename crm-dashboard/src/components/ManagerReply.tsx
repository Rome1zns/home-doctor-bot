'use client';

import { useRef, useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';

// Поле ответа менеджера. Отправка идёт через серверный прокси → admin-эндпоинт ядра,
// которое доставляет текст в WhatsApp и пишет messages(sender=manager). Cmd/Ctrl+Enter — отправить.
export default function ManagerReply({ conversationId }: { conversationId: string }) {
  const router = useRouter();
  const [text, setText] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [pending, startTransition] = useTransition();
  const inFlight = useRef(false);

  async function send() {
    const value = text.trim();
    if (!value || inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/conversations/${encodeURIComponent(conversationId)}/send`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: value }),
      });
      const data = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string };
      if (!res.ok || data.ok === false) {
        setError(mapError(data.error));
        return;
      }
      setText('');
      startTransition(() => router.refresh());
    } catch {
      setError('Сеть');
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  const disabled = busy || pending;
  return (
    <div className="card reply">
      <textarea
        className="reply__input"
        placeholder="Ответить клиенту…"
        value={text}
        rows={3}
        disabled={disabled}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            void send();
          }
        }}
      />
      <div className="reply__actions">
        {error && (
          <span className="toggle__error" role="alert">
            {error}
          </span>
        )}
        <button
          type="button"
          className="btn-primary reply__send"
          disabled={disabled || text.trim().length === 0}
          onClick={() => void send()}
        >
          {busy ? 'Отправка…' : 'Отправить'}
        </button>
      </div>
    </div>
  );
}

function mapError(code?: string): string {
  switch (code) {
    case 'core_not_configured':
      return 'Ядро не настроено';
    case 'core_unreachable':
      return 'Ядро недоступно';
    case 'send_failed':
      return 'Не доставлено';
    case 'channel_not_active':
      return 'Канал неактивен';
    case 'conversation_not_found':
      return 'Диалог не найден';
    default:
      return 'Ошибка';
  }
}
