// Форматирование для UI (даты, проценты, телефоны). Локаль ru-RU.

export function formatPercent(value: number, fractionDigits = 0): string {
  if (!Number.isFinite(value)) return '—';
  return `${(value * 100).toFixed(fractionDigits)}%`;
}

export function formatInt(value: number): string {
  return new Intl.NumberFormat('ru-RU').format(value);
}

/** Дельта в процентах между «сегодня» и «вчера» с подписью направления. */
export function formatDelta(today: number, yesterday: number): { text: string; dir: 'up' | 'down' | 'flat' } {
  if (yesterday === 0) {
    if (today === 0) return { text: '0%', dir: 'flat' };
    return { text: '+100%', dir: 'up' };
  }
  const ratio = (today - yesterday) / yesterday;
  const dir = ratio > 0.0001 ? 'up' : ratio < -0.0001 ? 'down' : 'flat';
  const sign = ratio > 0 ? '+' : '';
  return { text: `${sign}${(ratio * 100).toFixed(0)}%`, dir };
}

export function formatDateTime(iso: string, timeZone: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return new Intl.DateTimeFormat('ru-RU', {
    timeZone,
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  }).format(d);
}

export function formatDayLabel(dayKey: string): string {
  // dayKey: YYYY-MM-DD → DD.MM
  const [, m, d] = dayKey.split('-');
  return `${d}.${m}`;
}

export function formatPhone(phone: string | null): string {
  if (!phone) return '—';
  return phone;
}
