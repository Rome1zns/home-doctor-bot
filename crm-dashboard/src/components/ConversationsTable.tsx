'use client';

import { useMemo, useState } from 'react';
import BotToggle from './BotToggle';
import { useStreamRefresh } from './useStreamRefresh';
import { deriveStatus } from '@/lib/aggregate';
import {
  CHANNEL_LABELS,
  DERIVED_STATUS_BADGE,
  DERIVED_STATUS_LABELS,
  ESCALATION_REASON_LABELS,
  type ConversationRow,
  type DerivedStatus,
  type EscalationReason,
} from '@/lib/types';
import { formatDateTime, formatPhone } from '@/lib/format';

// Стабильная ссылка (иначе useStreamRefresh пересоздаёт подключение).
const STREAM_EVENTS = ['conversation', 'escalation'] as const;

type Filter = 'all' | DerivedStatus;

const FILTERS: { value: Filter; label: string }[] = [
  { value: 'all', label: 'Все' },
  { value: 'escalated', label: 'Нужен менеджер' },
  { value: 'bot', label: 'Ведёт бот' },
  { value: 'manager', label: 'Ведёт менеджер' },
  { value: 'closed', label: 'Закрытые' },
];

// Эскалации — наверх; дальше manager, bot, closed.
const STATUS_ORDER: Record<DerivedStatus, number> = {
  escalated: 0,
  manager: 1,
  bot: 2,
  closed: 3,
};

export default function ConversationsTable({
  rows,
  activeReasonByConv,
  timeZone,
}: {
  rows: ConversationRow[];
  activeReasonByConv: Record<string, EscalationReason>;
  timeZone: string;
}) {
  const [filter, setFilter] = useState<Filter>('all');

  // Realtime: изменение диалогов/эскалаций → router.refresh() (снапшот + пересортировка).
  useStreamRefresh('/api/stream/conversations', STREAM_EVENTS);

  const decorated = useMemo(() => {
    // Внутри групп сохраняем исходный порядок (last_message_at desc) — сортировка стабильна по i.
    return rows
      .map((c, i) => ({ c, i, status: deriveStatus(c, Boolean(activeReasonByConv[c.id])) }))
      .sort((a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status] || a.i - b.i);
  }, [rows, activeReasonByConv]);

  const visible = filter === 'all' ? decorated : decorated.filter((x) => x.status === filter);

  return (
    <>
      <div className="filters">
        {FILTERS.map((f) => (
          <button
            key={f.value}
            type="button"
            className={`filter-chip${filter === f.value ? ' filter-chip--active' : ''}`}
            onClick={() => setFilter(f.value)}
          >
            {f.label}
          </button>
        ))}
      </div>

      <div className="card table-wrap">
        {visible.length === 0 ? (
          <div className="empty">Диалогов нет.</div>
        ) : (
          <table className="data">
            <thead>
              <tr>
                <th>Клиент</th>
                <th>Канал</th>
                <th>Статус</th>
                <th>Эскалация</th>
                <th>Последнее сообщение</th>
                <th>Бот</th>
              </tr>
            </thead>
            <tbody>
              {visible.map(({ c, status }) => {
                const reason = activeReasonByConv[c.id];
                return (
                  <tr
                    key={c.id}
                    className={status === 'escalated' ? 'row--escalated' : undefined}
                  >
                    <td>
                      <div>{c.client?.name ?? <span className="muted">Без имени</span>}</div>
                      <div className="muted" style={{ fontSize: 12 }}>
                        {formatPhone(c.client?.phone ?? null)}
                        {c.client?.city ? ` · ${c.client.city}` : ''}
                      </div>
                    </td>
                    <td>{CHANNEL_LABELS[c.channel]}</td>
                    <td>
                      <span className={`badge ${DERIVED_STATUS_BADGE[status]}`}>
                        {DERIVED_STATUS_LABELS[status]}
                      </span>
                    </td>
                    <td>
                      {reason ? (
                        <span className="badge badge--active">
                          {ESCALATION_REASON_LABELS[reason]}
                        </span>
                      ) : (
                        <span className="muted">—</span>
                      )}
                    </td>
                    <td className="muted">{formatDateTime(c.last_message_at, timeZone)}</td>
                    <td>
                      <BotToggle
                        conversationId={c.id}
                        initialEnabled={c.bot_enabled}
                      />
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>
    </>
  );
}
