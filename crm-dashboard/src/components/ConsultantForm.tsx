'use client';

import { useRef, useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';

// Клиентская валидация (сервер валидирует повторно): KZ-номер +7XXXXXXXXXX / 8XXXXXXXXXX / 10 цифр.
function validPhone(s: string): boolean {
  const d = s.replace(/\D/g, '');
  return (d.length === 11 && (d.startsWith('7') || d.startsWith('8'))) || d.length === 10;
}

// Редактирование активного консультанта (имя + номер). Сохранение → POST /api/consultant (upsert
// в active_consultant). Бот читает таблицу на каждой передаче, поэтому новый номер применяется сразу.
export default function ConsultantForm({
  initialName,
  initialPhone,
}: {
  initialName: string;
  initialPhone: string;
}) {
  const router = useRouter();
  const [name, setName] = useState(initialName);
  const [phone, setPhone] = useState(initialPhone);
  const [error, setError] = useState<string | null>(null);
  const [ok, setOk] = useState(false);
  const [busy, setBusy] = useState(false);
  const [pending, startTransition] = useTransition();
  const inFlight = useRef(false);

  async function submit() {
    if (inFlight.current) return;
    setError(null);
    setOk(false);
    if (!validPhone(phone)) {
      setError('Номер в формате +7XXXXXXXXXX (11 цифр)');
      return;
    }

    inFlight.current = true;
    setBusy(true);
    try {
      const res = await fetch('/api/consultant', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: name.trim(), phone: phone.trim() }),
      });
      const data = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string };
      if (!res.ok || data.ok === false) {
        setError(mapError(data.error));
        return;
      }
      setOk(true);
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
    <div className="card sales-form">
      <div className="sales-form__row">
        <label className="field sales-form__field">
          <span>Имя консультанта (необязательно)</span>
          <input
            type="text"
            placeholder="напр. Айгерим"
            value={name}
            disabled={disabled}
            onChange={(e) => setName(e.target.value)}
          />
        </label>
        <label className="field sales-form__field">
          <span>Номер консультанта (WhatsApp)</span>
          <input
            type="tel"
            inputMode="tel"
            placeholder="+7 708 000 00 00"
            value={phone}
            disabled={disabled}
            onChange={(e) => setPhone(e.target.value)}
          />
        </label>
        <button
          type="button"
          className="btn-primary sales-form__save"
          disabled={disabled}
          onClick={() => void submit()}
        >
          {busy ? 'Сохраняю…' : 'Сохранить'}
        </button>
      </div>
      {error && (
        <div className="sales-form__msg sales-form__msg--err" role="alert">
          {error}
        </div>
      )}
      {ok && !error && (
        <div className="sales-form__msg sales-form__msg--ok">
          Сохранено — применится при следующей передаче, без перезапуска
        </div>
      )}
    </div>
  );
}

function mapError(code?: string): string {
  switch (code) {
    case 'invalid_phone':
      return 'Неверный номер. Формат: +7XXXXXXXXXX';
    case 'invalid_json':
      return 'Ошибка данных';
    case 'unauthorized':
      return 'Сессия истекла — войдите снова';
    case 'supabase_not_configured':
      return 'Хранилище не настроено';
    case 'save_failed':
      return 'Не удалось сохранить';
    default:
      return 'Ошибка';
  }
}
