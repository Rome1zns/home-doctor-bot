export interface KpiCardProps {
  label: string;
  value: string;
  sub?: string;
  delta?: { text: string; dir: 'up' | 'down' | 'flat' };
}

export default function KpiCard({ label, value, sub, delta }: KpiCardProps) {
  return (
    <div className="card kpi">
      <p className="kpi__label">{label}</p>
      <div className="kpi__value">{value}</div>
      {(sub || delta) && (
        <div className="kpi__sub">
          {delta && <span className={`delta delta--${delta.dir}`}>{delta.text}</span>}
          {sub && <span>{sub}</span>}
        </div>
      )}
    </div>
  );
}
