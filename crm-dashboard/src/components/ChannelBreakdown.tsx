import type { ChannelStat } from '@/lib/aggregate';
import { CHANNEL_LABELS } from '@/lib/types';
import { formatInt, formatPercent } from '@/lib/format';

export default function ChannelBreakdown({ stats }: { stats: ChannelStat[] }) {
  const hasData = stats.some((s) => s.conversations > 0);
  return (
    <div className="card panel">
      {hasData ? (
        <div className="channels">
          {stats.map((s) => (
            <div className="channel-row" key={s.channel}>
              <div className="channel-row__name">{CHANNEL_LABELS[s.channel]}</div>
              <div className="channel-row__track">
                <div className="channel-row__fill" style={{ width: `${s.share * 100}%` }} />
              </div>
              <div className="channel-row__meta">
                <b>{formatInt(s.conversations)}</b> · {formatPercent(s.share)} · продаж{' '}
                {formatInt(s.sales)}
              </div>
            </div>
          ))}
        </div>
      ) : (
        <div className="empty">Нет обращений за период.</div>
      )}
    </div>
  );
}
