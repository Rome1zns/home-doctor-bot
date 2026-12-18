import KpiCard from './KpiCard';
import type { SalesSummary } from '@/lib/aggregate';
import { formatInt } from '@/lib/format';

function tenge(n: number): string {
  return `${formatInt(n)} ₸`;
}

// YYYY-MM-DD → DD.MM.YYYY
function formatDateRu(date: string): string {
  const [y, m, d] = date.split('-');
  return `${d}.${m}.${y}`;
}

export default function SalesByDay({ summary }: { summary: SalesSummary }) {
  return (
    <>
      <div className="sales-totals">
        <KpiCard
          label="Продаж за неделю"
          value={formatInt(summary.weekCount)}
          sub={`сумма: ${tenge(summary.weekAmount)}`}
        />
        <KpiCard
          label="Продаж за месяц"
          value={formatInt(summary.monthCount)}
          sub={`сумма: ${tenge(summary.monthAmount)}`}
        />
      </div>

      <div className="card table-wrap">
        {summary.byDay.length === 0 ? (
          <div className="empty">Продаж пока не внесено.</div>
        ) : (
          <table className="data">
            <thead>
              <tr>
                <th>Дата</th>
                <th>Продаж</th>
                <th>Сумма</th>
              </tr>
            </thead>
            <tbody>
              {summary.byDay.map((r) => (
                <tr key={r.id}>
                  <td>{formatDateRu(r.date)}</td>
                  <td>{formatInt(r.sales_count)}</td>
                  <td>
                    {r.amount_tenge === null ? (
                      <span className="muted">—</span>
                    ) : (
                      tenge(r.amount_tenge)
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </>
  );
}
