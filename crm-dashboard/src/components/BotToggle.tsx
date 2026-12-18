'use client';

import { useEffect, useRef, useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';

export default function BotToggle({
  conversationId,
  initialEnabled,
}: {
  conversationId: string;
  initialEnabled: boolean;
}) {
  const router = useRouter();
  const [enabled, setEnabled] = useState(initialEnabled);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [pending, startTransition] = useTransition();
  const inFlight = useRef(false);
  const isBusy = pending || busy;

  useEffect(() => {
    if (!inFlight.current) setEnabled(initialEnabled);
  }, [initialEnabled]);

  async function toggle() {
    if (inFlight.current) return; // защита от гонки при двойном клике
    inFlight.current = true;
    setBusy(true);
    const target = !enabled;
    setError(null);
    setEnabled(target); // оптимистично
    try {
      const res = await fetch(`/api/conversations/${encodeURIComponent(conversationId)}/bot`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ enabled: target }),
      });
      const data = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string };
      if (!res.ok || data.ok === false) {
        setEnabled(!target); // откат
        setError(
          data.error === 'core_not_configured'
            ? 'Ядро не настроено'
            : data.error === 'core_unreachable'
              ? 'Ядро недоступно'
              : 'Ошибка',
        );
        return;
      }
      startTransition(() => router.refresh());
    } catch {
      setEnabled(!target);
      setError('Сеть');
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  return (
    <div className="toggle">
      <button
        type="button"
        className="toggle__switch"
        data-on={enabled ? 'true' : 'false'}
        data-loading={isBusy ? 'true' : 'false'}
        aria-pressed={enabled}
        aria-label={enabled ? 'Перевести диалог на менеджера' : 'Включить бота в диалоге'}
        disabled={isBusy}
        onClick={toggle}
      />
      <span className="toggle__label" aria-live="polite">
        {enabled ? 'Бот активен' : 'На менеджере'}
      </span>
      {isBusy && <span className="toggle__spinner" aria-hidden="true" />}
      {error && (
        <span className="toggle__error" role="alert">
          {error}
        </span>
      )}
    </div>
  );
}
