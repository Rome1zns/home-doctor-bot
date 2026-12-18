import Nav from '@/components/Nav';
import KpiCard from '@/components/KpiCard';
import DynamicsChart from '@/components/DynamicsChart';
import SalesEntryForm from '@/components/SalesEntryForm';
import SalesByDay from '@/components/SalesByDay';
import { getConversationsThisMonth, getRawData } from '@/lib/datasource';
import { buildDynamics, buildOverview, buildSalesSummary } from '@/lib/aggregate';
import { timezone } from '@/lib/env';
import { requireSession } from '@/lib/guard';
import { formatDelta, formatInt, formatPercent } from '@/lib/format';

// Свежие данные на каждый запрос (метрики не кэшируем).
export const dynamic = 'force-dynamic';

export default async function OverviewPage() {
  // Auth не должен зависеть только от формы URL: явный гард на серверной странице.
  await requireSession();

  const now = new Date();
  const tz = timezone();
  const [raw, conversationsThisMonth] = await Promise.all([
    getRawData(now),
    getConversationsThisMonth(now, tz),
  ]);

  const overview = buildOverview(raw.conversations, raw.events, raw.escalations, now, tz);
  const dynamics = buildDynamics(raw.conversations, now, tz, 14);
  const sales = buildSalesSummary(raw.salesDaily, now, tz);

  const delta = formatDelta(overview.conversationsToday, overview.conversationsYesterday);

  return (
    <>
      <Nav />
      <main className="page">
        <h1 className="page__title">Обзор</h1>
        <p className="page__subtitle">Метрики бота за последние 30 дней</p>

        <div className="kpi-grid">
          <KpiCard
            label="Обращений сегодня"
            value={formatInt(overview.conversationsToday)}
            delta={delta}
            sub={`вчера: ${formatInt(overview.conversationsYesterday)}`}
          />
          <KpiCard label="Обращений за месяц" value={formatInt(conversationsThisMonth)} />
          <KpiCard label="Обращений за 7 дней" value={formatInt(overview.conversations7d)} />
          <KpiCard
            label="Конверсия в продажу"
            value={formatPercent(overview.conversionRate, 1)}
            sub={`продаж ${formatInt(overview.salesPeriod)} из ${formatInt(overview.startedPeriod)}`}
          />
          <KpiCard
            label="Активные эскалации"
            value={formatInt(overview.activeEscalations)}
            sub={`ботов выключено: ${formatInt(overview.botDisabled)}`}
          />
        </div>

        <section className="section">
          <h2 className="section__title">Динамика обращений (14 дней)</h2>
          <DynamicsChart points={dynamics} />
        </section>

        <section className="section">
          <h2 className="section__title">Продажи по дням</h2>
          <SalesEntryForm />
          <SalesByDay summary={sales} />
        </section>
      </main>
    </>
  );
}
