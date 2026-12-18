import Link from 'next/link';
import { notFound } from 'next/navigation';
import Nav from '@/components/Nav';
import BotToggle from '@/components/BotToggle';
import MessageThreadLive from '@/components/MessageThreadLive';
import ManagerReply from '@/components/ManagerReply';
import CloseConversationButton from '@/components/CloseConversationButton';
import { getConversationDetail, type ConversationDetail } from '@/lib/datasource';
import { deriveStatus } from '@/lib/aggregate';
import { timezone } from '@/lib/env';
import { requireSession } from '@/lib/guard';
import {
  CHANNEL_LABELS,
  DERIVED_STATUS_BADGE,
  DERIVED_STATUS_LABELS,
  ESCALATION_REASON_LABELS,
} from '@/lib/types';
import { formatPhone } from '@/lib/format';

export const dynamic = 'force-dynamic';

export default async function ConversationDetailPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  // Auth не должен зависеть только от формы URL: явный гард на серверной странице.
  await requireSession();

  const { id } = await params;
  const tz = timezone();

  // При настроенном Supabase ошибка чтения НЕ подменяется выдуманными данными
  // (см. getConversationDetail) — показываем явное состояние ошибки, а не фейк.
  let detail: ConversationDetail | null;
  try {
    detail = await getConversationDetail(id);
  } catch (error) {
    console.error('[crm] не удалось загрузить карточку диалога:', error);
    return (
      <>
        <Nav />
        <main className="page">
          <Link href="/conversations" className="back-link">
            ← К списку диалогов
          </Link>
          <div className="card detail-head">
            <div className="detail-head__main">
              <h1 className="detail-head__name">Не удалось загрузить диалог</h1>
              <div className="detail-head__meta muted">
                Временная ошибка чтения данных. Обновите страницу позже.
              </div>
            </div>
          </div>
        </main>
      </>
    );
  }
  if (!detail) notFound();

  const { conversation: c, messages, activeEscalation } = detail;
  const status = deriveStatus(c, Boolean(activeEscalation));
  const isClosed = c.status === 'closed';

  return (
    <>
      <Nav />
      <main className="page">
        <Link href="/conversations" className="back-link">
          ← К списку диалогов
        </Link>

        <div className="card detail-head">
          <div className="detail-head__main">
            <h1 className="detail-head__name">{c.client?.name ?? 'Без имени'}</h1>
            <div className="detail-head__meta muted">
              {formatPhone(c.client?.phone ?? null)}
              {c.client?.city ? ` · ${c.client.city}` : ''} · {CHANNEL_LABELS[c.channel]}
            </div>
          </div>
          <div className="detail-head__badges">
            <span className={`badge ${DERIVED_STATUS_BADGE[status]}`}>
              {DERIVED_STATUS_LABELS[status]}
            </span>
            {activeEscalation && (
              <span className="badge badge--active">
                {ESCALATION_REASON_LABELS[activeEscalation.reason]}
              </span>
            )}
          </div>
        </div>

        <div className="card detail-controls">
          <BotToggle
            conversationId={c.id}
            initialEnabled={c.bot_enabled}
          />
          <CloseConversationButton conversationId={c.id} disabled={isClosed} />
        </div>

        <MessageThreadLive conversationId={c.id} messages={messages} timeZone={tz} />

        <ManagerReply conversationId={c.id} />
      </main>
    </>
  );
}
