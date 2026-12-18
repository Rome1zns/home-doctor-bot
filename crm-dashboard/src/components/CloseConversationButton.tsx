'use client';

import { useRef, useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';

// Кнопка «Закрыть диалог»: серверный прокси → admin-эндпоинт ядра (status='closed' + снятие
// активной эскалации). Если диалог уже закрыт — кнопка задизейблена.
export default function CloseConversationButton({
  conversationId,
  disabled,
}: {
  conversationId: string;
  disabled?: boolean;
}) {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [pending, startTransition] = useTransition();
  const inFlight = useRef(false);

  async function close() {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/conversations/${encodeURIComponent(conversationId)}/close`, {
        method: 'POST',
      });
      const data = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string };
      if (!res.ok || data.ok === false) {
        setError('Ошибка');
        return;
      }
      startTransition(() => router.refresh());
    } catch {
      setError('Сеть');
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  return (
    <div className="close-ctl">
      <button
        type="button"
        className="btn-secondary"
        disabled={disabled || busy || pending}
        onClick={() => void close()}
      >
        {disabled ? 'Диалог закрыт' : busy ? 'Закрываю…' : 'Закрыть диалог'}
      </button>
      {error && (
        <span className="toggle__error" role="alert">
          {error}
        </span>
      )}
    </div>
  );
}
