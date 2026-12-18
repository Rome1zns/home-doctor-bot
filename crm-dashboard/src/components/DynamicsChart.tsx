import type { DynamicsPoint } from '@/lib/aggregate';
import { formatDayLabel } from '@/lib/format';

export default function DynamicsChart({ points }: { points: DynamicsPoint[] }) {
  const max = Math.max(1, ...points.map((p) => p.count));
  return (
    <div className="card panel">
      <div className="bars">
        {points.map((p, i) => {
          const isLast = i === points.length - 1;
          return (
            <div className="bars__col" key={p.day}>
              <span className="bars__count">{p.count}</span>
              <div
                className={`bars__bar${isLast ? ' bars__bar--last' : ''}`}
                style={{ height: `${(p.count / max) * 100}%` }}
                title={`${p.day}: ${p.count}`}
              />
              <span className="bars__day">{formatDayLabel(p.day)}</span>
            </div>
          );
        })}
      </div>
    </div>
  );
}
