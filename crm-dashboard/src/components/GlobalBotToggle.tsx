'use client';

import { useEffect, useRef, useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';

/**
 * Одна глобальная кнопка «бот во всех чатах».
 * - есть включённые диалоги → «Выключить бота во всех чатах» (действие: выключить всех);
 * - все выключены → «Включить бота во всех чатах» (действие: включить всех).
 * Состояние выводится из серверных строк (initialAnyEnabled) и переживает перезагрузку.
 * После действия router.refresh() пересинхронизирует построчные тумблеры (их useEffect ловит
 * новый initialEnabled). Оптимистичный UI + откат при ошибке.
 */
export default function GlobalBotToggle({ initialAnyEnabled }: { initialAnyEnabled: boolean }) {
  const router = useRouter();
  // anyEnabled = «бот где-то работает». true → кнопка выключает всех; false → включает всех.
  const [anyEnabled, setAnyEnabled] = useState(initialAnyEnabled);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [pending, startTransition] = useTransition();
  const inFlight = useRef(false);
  const isBusy = pending || busy;

  // Следуем за серверным состоянием после refresh (если не в процессе своего запроса).
  useEffect(() => {
    if (!inFlight.current) setAnyEnabled(initialAnyEnabled);
  }, [initialAnyEnabled]);

  async function apply() {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError(null);
    setNotice(null);
    const target = !anyEnabled; // true → включить всех, false → выключить всех
    setAnyEnabled(target); // оптимистично
    try {
      const res = await fetch('/api/conversations/bot-all', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ enabled: target }),
      });
      const data = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string };
      if (!res.ok || data.ok === false) {
        setAnyEnabled(!target); // откат
        setError(
          data.error === 'core_not_configured'
            ? 'Ядро не настроено'
            : data.error === 'core_unreachable'
              ? 'Ядро недоступно'
              : 'Ошибка',
        );
        return;
      }
      setNotice(target ? 'Бот включён во всех чатах' : 'Бот выключен во всех чатах');
      startTransition(() => router.refresh());
    } catch {
      setAnyEnabled(!target);
      setError('Сеть');
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  return (
    <div className="global-bot">
      <button
        type="button"
        className="global-bot__btn"
        data-danger={anyEnabled ? 'true' : 'false'}
        disabled={isBusy}
        aria-busy={isBusy}
        onClick={apply}
      >
        {anyEnabled ? 'Выключить бота во всех чатах' : 'Включить бота во всех чатах'}
      </button>
      {isBusy && <span className="toggle__spinner" aria-hidden="true" />}
      {notice && (
        <span className="global-bot__notice" aria-live="polite">
          {notice}
        </span>
      )}
      {error && (
        <span className="toggle__error" role="alert">
          {error}
        </span>
      )}
    </div>
  );
}
