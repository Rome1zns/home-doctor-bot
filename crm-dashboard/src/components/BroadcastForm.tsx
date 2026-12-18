'use client';

import { useMemo, useRef, useState } from 'react';

// Форма массовой рассылки Instagram. Поток (по шагам, получателей владелец выбирает САМ):
//   «Показать клиентов» → POST /api/broadcast/recipients {limit} (последние диалоги из Graph API,
//   партия 30; кнопка «Показать ещё 30» догружает дальше) → список с чекбоксами — выбираемы ВСЕ,
//   независимо от давности (ограничение «только окно 24ч» снято по решению владельца; бейдж
//   «в окне 24ч» — информационный) → текст + «Отправить выбранным (N)» → подтверждение →
//   последовательная отправка по одному (POST /api/broadcast/send) с паузой → отчёт в UI.
// Давним собеседникам ядро автоматически пробует тег HUMAN_AGENT; что Instagram всё равно отклонил
// (запрет на стороне платформы) — попадает в отчёт отдельной строкой.
// Ничего не сохраняется: получатели/выбор/результаты живут только в состоянии этой страницы.

interface Recipient {
  igsid: string;
  username: string | null;
  lastInboundAt: string | null;
  eligible: boolean;
}

interface SendFailure {
  igsid: string;
  username: string | null;
  outsideWindow: boolean;
  error: string;
}

type Phase = 'idle' | 'loading' | 'pick' | 'confirm' | 'sending' | 'done';

/** Пауза между отправками, мс — темп рассылки (лимиты Meta, анти-спам). */
const SEND_PAUSE_MS = 1500;
const MAX_TEXT_LENGTH = 1000;
/** Размер партии получателей («Показать ещё 30»). Потолок за раз держит ядро (300). */
const BATCH_SIZE = 30;
const HOUR_MS = 60 * 60 * 1000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function displayName(r: { igsid: string; username: string | null }): string {
  return r.username ? `@${r.username}` : `клиент ${r.igsid.slice(-6)}`;
}

/** «Писал(а) N назад» по последнему входящему. */
function agoLabel(iso: string | null): string {
  if (!iso) return 'входящих не видно';
  const ms = Date.now() - Date.parse(iso);
  if (!Number.isFinite(ms) || ms < 0) return 'только что';
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 60) return `писал(а) ${Math.max(1, minutes)} мин назад`;
  const hours = Math.floor(ms / HOUR_MS);
  if (hours < 24) return `писал(а) ${hours} ч назад`;
  const days = Math.floor(hours / 24);
  if (days < 60) return `писал(а) ${days} дн назад`;
  const months = Math.floor(days / 30);
  return `писал(а) ${months} мес назад`;
}

/** Давность последнего входящего в часах (Infinity — не видно). */
function hoursAgo(iso: string | null): number {
  if (!iso) return Number.POSITIVE_INFINITY;
  const ms = Date.now() - Date.parse(iso);
  return Number.isFinite(ms) ? ms / HOUR_MS : Number.POSITIVE_INFINITY;
}

export default function BroadcastForm() {
  const [text, setText] = useState('');
  const [phase, setPhase] = useState<Phase>('idle');
  const [error, setError] = useState<string | null>(null);
  const [recipients, setRecipients] = useState<Recipient[]>([]);
  const [limit, setLimit] = useState(BATCH_SIZE);
  const [moreBusy, setMoreBusy] = useState(false);
  const [exhausted, setExhausted] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [sentCount, setSentCount] = useState(0);
  const [totalToSend, setTotalToSend] = useState(0);
  const [failures, setFailures] = useState<SendFailure[]>([]);
  const inFlight = useRef(false);

  const selectedCount = selected.size;

  async function fetchRecipients(nextLimit: number): Promise<Recipient[] | null> {
    const res = await fetch('/api/broadcast/recipients', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ limit: nextLimit }),
    });
    const data = (await res.json().catch(() => ({}))) as {
      ok?: boolean;
      recipients?: Recipient[];
      error?: string;
    };
    if (!res.ok || data.ok === false || !Array.isArray(data.recipients)) {
      setError(mapError(data.error));
      return null;
    }
    return data.recipients;
  }

  /** Шаг 1: первая партия (30). */
  async function loadRecipients() {
    if (inFlight.current) return;
    setError(null);
    inFlight.current = true;
    setPhase('loading');
    try {
      const list = await fetchRecipients(BATCH_SIZE);
      if (!list) {
        setPhase('idle');
        return;
      }
      if (list.length === 0) {
        setError('Диалоги в Instagram не найдены');
        setPhase('idle');
        return;
      }
      setRecipients(list);
      setLimit(BATCH_SIZE);
      setExhausted(list.length < BATCH_SIZE);
      // По умолчанию выбраны те, кто в окне 24ч (доставка гарантирована) — остальных добавляете сами.
      setSelected(new Set(list.filter((r) => r.eligible).map((r) => r.igsid)));
      setPhase('pick');
    } catch {
      setError('Сеть недоступна — попробуйте ещё раз');
      setPhase('idle');
    } finally {
      inFlight.current = false;
    }
  }

  /** «Показать ещё 30»: догружаем партию, выбор уже отмеченных сохраняется. */
  async function loadMore() {
    if (moreBusy) return;
    setError(null);
    setMoreBusy(true);
    try {
      const nextLimit = limit + BATCH_SIZE;
      const list = await fetchRecipients(nextLimit);
      if (list) {
        setExhausted(list.length < nextLimit);
        setRecipients(list);
        setLimit(nextLimit);
      }
    } catch {
      setError('Сеть недоступна — попробуйте ещё раз');
    } finally {
      setMoreBusy(false);
    }
  }

  function toggle(igsid: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(igsid)) next.delete(igsid);
      else next.add(igsid);
      return next;
    });
  }

  /** Кнопки-группы: выбрать клиентов по давности последнего сообщения (null — всех загруженных). */
  function selectByRecency(maxHours: number | null) {
    setSelected(
      new Set(
        recipients
          .filter((r) => maxHours === null || hoursAgo(r.lastInboundAt) <= maxHours)
          .map((r) => r.igsid),
      ),
    );
  }

  function goConfirm() {
    setError(null);
    const trimmed = text.trim();
    if (trimmed.length === 0) {
      setError('Введите текст сообщения');
      return;
    }
    if (trimmed.length > MAX_TEXT_LENGTH) {
      setError(`Сообщение слишком длинное (максимум ${MAX_TEXT_LENGTH} символов)`);
      return;
    }
    if (selectedCount === 0) {
      setError('Не выбран ни один получатель');
      return;
    }
    setPhase('confirm');
  }

  /** Шаг 3: подтверждённая отправка — по одному с паузой, прогресс и отчёт в UI. */
  async function sendAll() {
    if (inFlight.current) return;
    inFlight.current = true;
    setPhase('sending');
    setSentCount(0);
    setFailures([]);
    const message = text.trim();
    const targets = recipients.filter((r) => selected.has(r.igsid));
    setTotalToSend(targets.length);

    let sent = 0;
    const failed: SendFailure[] = [];
    for (let i = 0; i < targets.length; i++) {
      const target = targets[i];
      try {
        const res = await fetch('/api/broadcast/send', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ igsid: target.igsid, text: message }),
        });
        const data = (await res.json().catch(() => ({}))) as {
          ok?: boolean;
          outsideWindow?: boolean;
          error?: string;
        };
        if (res.ok && data.ok !== false) {
          sent++;
          setSentCount(sent);
        } else {
          failed.push({
            igsid: target.igsid,
            username: target.username,
            outsideWindow: data.outsideWindow === true,
            error: data.error ?? `HTTP ${res.status}`,
          });
          setFailures([...failed]);
        }
      } catch {
        failed.push({ igsid: target.igsid, username: target.username, outsideWindow: false, error: 'network' });
        setFailures([...failed]);
      }
      if (i < targets.length - 1) await sleep(SEND_PAUSE_MS);
    }

    setPhase('done');
    inFlight.current = false;
  }

  function resetAll() {
    setPhase('idle');
    setRecipients([]);
    setLimit(BATCH_SIZE);
    setExhausted(false);
    setSelected(new Set());
    setSentCount(0);
    setTotalToSend(0);
    setFailures([]);
    setError(null);
  }

  const busy = phase === 'loading' || phase === 'sending';
  const windowFailures = failures.filter((f) => f.outsideWindow);
  const otherFailures = failures.filter((f) => !f.outsideWindow);
  const countWithin = (h: number | null) =>
    recipients.filter((r) => h === null || hoursAgo(r.lastInboundAt) <= h).length;

  return (
    <div className="card">
      {/* ── Шаг 1: клиенты ── */}
      {(phase === 'idle' || phase === 'loading') && (
        <div>
          <div style={{ marginBottom: 10, opacity: 0.75 }}>
            Шаг 1 из 3 — загрузите клиентов из Instagram (последние {BATCH_SIZE} диалогов; дальше
            можно догружать ещё по {BATCH_SIZE}).
          </div>
          <button type="button" className="btn-primary" disabled={busy} onClick={() => void loadRecipients()}>
            {phase === 'loading' ? 'Загружаю клиентов…' : `Показать клиентов из Instagram (${BATCH_SIZE})`}
          </button>
        </div>
      )}

      {/* ── Шаг 2: выбор получателей + текст ── */}
      {phase === 'pick' && (
        <div>
          <div style={{ marginBottom: 10, opacity: 0.75 }}>
            Шаг 2 из 3 — отметьте, кому отправить. Выбирать можно любого. Метка «в окне 24ч» —
            у таких доставка гарантирована; давним собеседникам Instagram может отклонить доставку —
            результат по каждому будет в отчёте.
          </div>

          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginBottom: 12 }}>
            <button type="button" className="btn-primary" onClick={() => selectByRecency(null)}>
              Выбрать всех ({recipients.length})
            </button>
            <button type="button" className="logout-btn" onClick={() => selectByRecency(24)}>
              За 24 часа ({countWithin(24)})
            </button>
            <button type="button" className="logout-btn" onClick={() => selectByRecency(24 * 7)}>
              За неделю ({countWithin(24 * 7)})
            </button>
            <button type="button" className="logout-btn" onClick={() => selectByRecency(24 * 30)}>
              За месяц ({countWithin(24 * 30)})
            </button>
            <button type="button" className="logout-btn" onClick={() => setSelected(new Set())}>
              Снять выбор
            </button>
          </div>

          <div style={{ maxHeight: 340, overflowY: 'auto', border: '1px solid rgba(128,128,128,.25)', borderRadius: 8, padding: 10, marginBottom: 10 }}>
            <div style={{ fontWeight: 600, marginBottom: 6 }}>
              Клиенты ({recipients.length}) · выбрано: {selectedCount}
            </div>
            {recipients.map((r) => (
              <label key={r.igsid} style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '4px 0', cursor: 'pointer' }}>
                <input type="checkbox" checked={selected.has(r.igsid)} onChange={() => toggle(r.igsid)} />
                <span style={{ fontWeight: 500 }}>{displayName(r)}</span>
                <span style={{ opacity: 0.6, fontSize: 13 }}>{agoLabel(r.lastInboundAt)}</span>
                {r.eligible && (
                  <span style={{ fontSize: 12, padding: '1px 6px', borderRadius: 6, background: 'rgba(0,160,80,.15)' }}>
                    в окне 24ч
                  </span>
                )}
              </label>
            ))}
          </div>

          <div style={{ marginBottom: 12 }}>
            <button type="button" className="logout-btn" disabled={moreBusy || exhausted} onClick={() => void loadMore()}>
              {moreBusy ? 'Догружаю…' : exhausted ? 'Больше диалогов нет' : `Показать ещё ${BATCH_SIZE}`}
            </button>
          </div>

          <label className="field">
            <span>Текст сообщения</span>
            <textarea
              rows={4}
              placeholder="Например: Здравствуйте! У нас пополнение ассортимента — напишите, поможем подобрать."
              value={text}
              maxLength={MAX_TEXT_LENGTH}
              onChange={(e) => setText(e.target.value)}
              style={{ resize: 'vertical', width: '100%' }}
            />
          </label>

          <div style={{ display: 'flex', gap: 10, marginTop: 12 }}>
            <button type="button" className="btn-primary" disabled={selectedCount === 0} onClick={goConfirm}>
              Отправить выбранным ({selectedCount})
            </button>
            <button type="button" className="logout-btn" onClick={resetAll}>
              Отмена
            </button>
          </div>
        </div>
      )}

      {/* ── Шаг 3: подтверждение ── */}
      {phase === 'confirm' && (
        <div>
          <div style={{ marginBottom: 10 }}>
            Шаг 3 из 3 — сообщение уйдёт <strong>{selectedCount}</strong> клиентам в Instagram Direct:
          </div>
          <div style={{ border: '1px solid rgba(128,128,128,.25)', borderRadius: 8, padding: 10, marginBottom: 12, whiteSpace: 'pre-wrap' }}>
            {text.trim()}
          </div>
          <div style={{ display: 'flex', gap: 10 }}>
            <button type="button" className="btn-primary" onClick={() => void sendAll()}>
              Да, отправить {selectedCount} клиентам
            </button>
            <button type="button" className="logout-btn" onClick={() => setPhase('pick')}>
              Назад к выбору
            </button>
          </div>
        </div>
      )}

      {/* ── Отправка ── */}
      {phase === 'sending' && (
        <div role="status">
          Отправка… <strong>{sentCount}</strong> из {totalToSend}
          {failures.length > 0 && <> · не доставлено: {failures.length}</>}
          <div style={{ marginTop: 6, opacity: 0.7 }}>
            Не закрывайте страницу до конца отправки — рассылка идёт с паузами между сообщениями.
          </div>
        </div>
      )}

      {/* ── Отчёт ── */}
      {phase === 'done' && (
        <div>
          <div>
            Готово. Доставлено: <strong>{sentCount}</strong> из {totalToSend}
            {failures.length > 0 && <> · Не доставлено: <strong>{failures.length}</strong></>}
          </div>
          {windowFailures.length > 0 && (
            <div style={{ marginTop: 8, opacity: 0.8 }}>
              Instagram отклонил как давних собеседников (правило платформы, {windowFailures.length}):{' '}
              {windowFailures.slice(0, 15).map(displayName).join(', ')}
              {windowFailures.length > 15 && ' …'}
            </div>
          )}
          {otherFailures.length > 0 && (
            <div style={{ marginTop: 8, opacity: 0.8 }}>
              Другие ошибки ({otherFailures.length}):{' '}
              {otherFailures.slice(0, 10).map(displayName).join(', ')}
              {otherFailures.length > 10 && ' …'}
            </div>
          )}
          <button type="button" className="btn-primary" onClick={resetAll} style={{ marginTop: 12 }}>
            Новая рассылка
          </button>
        </div>
      )}

      {error && (
        <div className="sales-form__msg sales-form__msg--err" role="alert" style={{ marginTop: 10 }}>
          {error}
        </div>
      )}
    </div>
  );
}

function mapError(code?: string): string {
  switch (code) {
    case 'unauthorized':
      return 'Сессия истекла — войдите снова';
    case 'core_not_configured':
      return 'Связь с ботом не настроена (адрес/ключ рассылки)';
    case 'core_unreachable':
      return 'Бот недоступен — попробуйте позже';
    case 'ig_token_missing':
      return 'Не задан токен Instagram на сервере бота';
    default:
      if (code?.startsWith('ig_conversations_failed')) {
        return `Instagram не отдал список диалогов: ${code.replace('ig_conversations_failed: ', '')}`;
      }
      return code ? `Ошибка (${code}) — попробуйте ещё раз` : 'Ошибка — попробуйте ещё раз';
  }
}
