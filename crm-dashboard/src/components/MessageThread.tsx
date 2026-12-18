import {
  MESSAGE_KIND_LABELS,
  MESSAGE_SENDER_LABELS,
  type MessageRow,
} from '@/lib/types';
import { formatDateTime } from '@/lib/format';

// Переписка целиком, хронологически. Для нетекстовых сообщений — подпись типа (без
// проигрывания); тело = текст или расшифровка (для голосовых) или «—».
export default function MessageThread({
  messages,
  timeZone,
}: {
  messages: MessageRow[];
  timeZone: string;
}) {
  if (messages.length === 0) {
    return <div className="card empty">Сообщений пока нет.</div>;
  }
  return (
    <div className="card thread">
      {messages.map((m) => {
        const body = m.text ?? m.transcript ?? '—';
        return (
          <div key={m.id} className={`msg msg--${m.sender}`}>
            <div className="msg__bubble">
              <div className="msg__meta">
                <span className="msg__sender">{MESSAGE_SENDER_LABELS[m.sender]}</span>
                {m.kind !== 'text' && <span className="msg__kind">{MESSAGE_KIND_LABELS[m.kind]}</span>}
                <span className="msg__time">{formatDateTime(m.created_at, timeZone)}</span>
              </div>
              <div className="msg__body">{body}</div>
            </div>
          </div>
        );
      })}
    </div>
  );
}
