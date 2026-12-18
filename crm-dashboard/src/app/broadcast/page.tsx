// Раздел «Рассылка»: массовая отправка текста в Instagram Direct последним (до 100) собеседникам.
// Получатели НЕ выбираются вручную и НИГДЕ не сохраняются: список тянется из Instagram Graph API
// в момент отправки (без БД). Отправка идёт только тем, у кого открыто окно 24 часа (ограничение
// Instagram/Meta: свободный текст — лишь тем, кто писал нам в последние 24 часа; вне окна Meta
// отклоняет отправку, а массовые обходы грозят блокировкой аккаунта).

import Nav from '@/components/Nav';
import BroadcastForm from '@/components/BroadcastForm';
import { requireSession } from '@/lib/guard';

// Свежие данные на каждый запрос.
export const dynamic = 'force-dynamic';

export default async function BroadcastPage() {
  // Явный гард на серверной странице (как в остальных разделах).
  await requireSession('/broadcast');

  return (
    <>
      <Nav />
      <main className="page">
        <h1 className="page__title">Рассылка в Instagram</h1>
        <p className="page__subtitle">
          Список клиентов берётся из Instagram в момент рассылки (партиями по 30, можно догружать
          ещё) и нигде не сохраняется. Вы сами отмечаете, кому отправить — по одному или
          кнопками-группами по давности. Отправить можно любому из списка; давним собеседникам
          Instagram может отклонить доставку со своей стороны — результат по каждому виден в отчёте.
        </p>

        <section className="section">
          <BroadcastForm />
        </section>
      </main>
    </>
  );
}
