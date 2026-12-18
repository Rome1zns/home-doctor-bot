// Серверный auth-гард для защищённых страниц. Дублирует проверку middleware прямо в
// странице, чтобы доступ НИКОГДА не зависел только от формы URL (если страница случайно
// выпала из matcher middleware — сессия всё равно обязательна). Использует тот же
// подписанный cookie-токен (lib/session). Только для server-компонентов/route handlers.

import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { COOKIE_NAME, verifySession, type SessionPayload } from './session';

/**
 * Требует валидную сессию. Возвращает payload или редиректит на /login (с next),
 * как и middleware. Вызывать в начале защищённой серверной страницы.
 */
export async function requireSession(nextPath?: string): Promise<SessionPayload> {
  const store = await cookies();
  const token = store.get(COOKIE_NAME)?.value;
  const session = token ? await verifySession(token, Date.now()) : null;
  if (!session) {
    const target =
      nextPath && nextPath !== '/' ? `/login?next=${encodeURIComponent(nextPath)}` : '/login';
    redirect(target);
  }
  return session;
}
