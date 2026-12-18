import {
  CHANNEL_LABELS,
  ESCALATION_REASON_LABELS,
  type EscalationRow,
} from '@/lib/types';
import { formatDateTime } from '@/lib/format';

export default function EscalationsTable({
  rows,
  timeZone,
  limit = 10,
}: {
  rows: EscalationRow[];
  timeZone: string;
  limit?: number;
}) {
  const shown = rows.slice(0, limit);
  return (
    <div className="card table-wrap">
      {shown.length === 0 ? (
        <div className="empty">Эскалаций за период нет.</div>
      ) : (
        <table className="data">
          <thead>
            <tr>
              <th>Клиент</th>
              <th>Канал</th>
              <th>Причина</th>
              <th>Когда</th>
              <th>Статус</th>
            </tr>
          </thead>
          <tbody>
            {shown.map((e) => {
              const active = !e.resolved_at;
              return (
                <tr key={e.id}>
                  <td>{e.client_name ?? <span className="muted">—</span>}</td>
                  <td>{e.channel ? CHANNEL_LABELS[e.channel] : <span className="muted">—</span>}</td>
                  <td>{ESCALATION_REASON_LABELS[e.reason]}</td>
                  <td className="muted">{formatDateTime(e.created_at, timeZone)}</td>
                  <td>
                    <span className={`badge ${active ? 'badge--active' : 'badge--resolved'}`}>
                      {active ? 'Активна' : 'Решена'}
                    </span>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </div>
  );
}
