// Раздел «Консультант»: показывает активного консультанта (имя + номер) и форму редактирования.
// Источник истины — таблица Supabase active_consultant; бот читает её на каждой передаче клиента,
// поэтому смена номера применяется сразу, без перезапуска бота.

import Nav from '@/components/Nav';
import ConsultantForm from '@/components/ConsultantForm';
import { getSupabaseClient } from '@/lib/supabase';
import { requireSession } from '@/lib/guard';

// Свежие данные на каждый запрос.
export const dynamic = 'force-dynamic';

function displayPhone(phone: string | null | undefined): string {
  const d = (phone ?? '').replace(/\D/g, '');
  return d ? `+${d}` : '—';
}

export default async function SettingsPage() {
  // Явный гард на серверной странице (как в обзоре): доступ не зависит только от формы URL.
  await requireSession('/settings');

  let name = '';
  let phone = '';
  let updatedAt: string | null = null;

  const sb = getSupabaseClient();
  if (sb) {
    const { data } = await sb
      .from('active_consultant')
      .select('name, phone, updated_at')
      .eq('id', true)
      .maybeSingle();
    name = (data?.name as string | null) ?? '';
    phone = (data?.phone as string | null) ?? '';
    updatedAt = (data?.updated_at as string | null) ?? null;
  }

  return (
    <>
      <Nav />
      <main className="page">
        <h1 className="page__title">Консультант</h1>
        <p className="page__subtitle">
          Номер, на который бот передаёт клиентов. Меняется здесь и применяется сразу — без
          перезапуска бота.
        </p>

        <section className="section">
          <h2 className="section__title">Сейчас на смене</h2>
          <div className="card">
            <div style={{ fontSize: 18 }}>
              <strong>{name || 'Имя не задано'}</strong> · {displayPhone(phone)}
            </div>
            {updatedAt && (
              <div style={{ opacity: 0.6, marginTop: 6, fontSize: 13 }}>
                обновлено: {new Date(updatedAt).toLocaleString('ru-RU')}
              </div>
            )}
          </div>
        </section>

        <section className="section">
          <h2 className="section__title">Сменить консультанта</h2>
          <ConsultantForm initialName={name} initialPhone={phone ? `+${phone.replace(/\D/g, '')}` : ''} />
        </section>
      </main>
    </>
  );
}
