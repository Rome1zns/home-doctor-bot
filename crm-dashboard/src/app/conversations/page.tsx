import Nav from '@/components/Nav';
import ConversationsTable from '@/components/ConversationsTable';
import GlobalBotToggle from '@/components/GlobalBotToggle';
import KpiCard from '@/components/KpiCard';
import { getConversationsThisMonth, getRawData } from '@/lib/datasource';
import { buildTodayCounters } from '@/lib/aggregate';
import { timezone } from '@/lib/env';
import { formatInt, formatPercent } from '@/lib/format';
import type { EscalationReason } from '@/lib/types';

export const dynamic = 'force-dynamic';

export default async function ConversationsPage() {
  const now = new Date();
  const tz = timezone();
  const [raw, conversationsThisMonth] = await Promise.all([
    getRawData(now),
    getConversationsThisMonth(now, tz),
  ]);

  // Причина активной (не решённой) эскалации по диалогу — для бейджа и фильтра.
  const activeReasonByConv: Record<string, EscalationReason> = {};
  for (const e of raw.escalations) {
    if (!e.resolved_at) activeReasonByConv[e.conversation_id] = e.reason;
  }

  // Базовый порядок — свежие сверху; эскалации поднимет наверх сама таблица.
  const rows = [...raw.conversations].sort((a, b) =>
    b.last_message_at.localeCompare(a.last_message_at),
  );

  const today = buildTodayCounters(raw.conversations, raw.events, raw.orders, now, tz);

  // Состояние глобальной кнопки: «бот где-то работает» = есть незакрытый диалог с bot_enabled.
  const anyBotEnabled = rows.some((r) => r.bot_enabled && r.status !== 'closed');

  return (
    <>
      <Nav />
      <main className="page">
        <h1 className="page__title">Диалоги</h1>
        <p className="page__subtitle">
          Управление ботом по диалогу. Выключенный бот молчит — отвечает менеджер.
        </p>

        <div className="today-strip">
          <KpiCard label="Обращения сегодня" value={formatInt(today.conversationsToday)} />
          <KpiCard label="Обращения за месяц" value={formatInt(conversationsThisMonth)} />
          <KpiCard label="Дошли до заказа" value={formatInt(today.reachedOrderToday)} />
          <KpiCard label="Конверсия сегодня" value={formatPercent(today.conversionToday)} />
        </div>

        <div className="actions-bar">
          <GlobalBotToggle initialAnyEnabled={anyBotEnabled} />
        </div>

        <ConversationsTable rows={rows} activeReasonByConv={activeReasonByConv} timeZone={tz} />
      </main>
    </>
  );
}
