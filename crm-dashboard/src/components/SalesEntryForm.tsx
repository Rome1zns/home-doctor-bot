'use client';

import { useRef, useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';

// Дата по локальному времени браузера (а не UTC) — консультант вносит «за сегодня».
function todayLocal(): string {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function validInt(s: string): boolean {
  const t = s.trim();
  return /^\d+$/.test(t) && Number.isInteger(Number(t)) && Number(t) >= 0;
}

// Ручной ввод продаж за день. Повторная отправка за ту же дату перезаписывает запись («правка»).
export default function SalesEntryForm() {
  const router = useRouter();
  const [date, setDate] = useState(todayLocal);
  const [count, setCount] = useState('');
  const [amount, setAmount] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [ok, setOk] = useState(false);
  const [busy, setBusy] = useState(false);
  const [pending, startTransition] = useTransition();
  const inFlight = useRef(false);

  async function submit() {
    if (inFlight.current) return;
    setError(null);
    setOk(false);
    if (!date) {
      setError('Укажите дату');
      return;
    }
    if (!validInt(count)) {
      setError('Количество — целое число ≥ 0');
      return;
    }
    if (amount.trim() !== '' && !validInt(amount)) {
      setError('Сумма — целое число ≥ 0 или пусто');
      return;
    }

    inFlight.current = true;
    setBusy(true);
    try {
      const res = await fetch('/api/sales', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          date,
          sales_count: Number(count),
          amount_tenge: amount.trim() === '' ? null : Number(amount),
        }),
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
          <span>Дата</span>
          <input
            type="date"
            value={date}
            max={todayLocal()}
            disabled={disabled}
            onChange={(e) => setDate(e.target.value)}
          />
        </label>
        <label className="field sales-form__field">
          <span>Продаж</span>
          <input
            type="number"
            inputMode="numeric"
            min={0}
            step={1}
            placeholder="напр. 10"
            value={count}
            disabled={disabled}
            onChange={(e) => setCount(e.target.value)}
          />
        </label>
        <label className="field sales-form__field">
          <span>Сумма, ₸ (необязательно)</span>
          <input
            type="number"
            inputMode="numeric"
            min={0}
            step={1}
            placeholder="напр. 150000"
            value={amount}
            disabled={disabled}
            onChange={(e) => setAmount(e.target.value)}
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
      {ok && !error && <div className="sales-form__msg sales-form__msg--ok">Сохранено</div>}
    </div>
  );
}

function mapError(code?: string): string {
  switch (code) {
    case 'invalid_date':
      return 'Неверная дата';
    case 'invalid_sales_count':
      return 'Количество — целое ≥ 0';
    case 'invalid_amount':
      return 'Сумма — целое ≥ 0';
    case 'supabase_not_configured':
      return 'Хранилище не настроено';
    case 'save_failed':
      return 'Не удалось сохранить';
    default:
      return 'Ошибка';
  }
}
