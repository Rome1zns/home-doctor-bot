'use server';

import { timingSafeEqual } from 'node:crypto';
import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { crmAdminEmail, crmAdminPassword, isAuthConfigured } from '@/lib/env';
import { COOKIE_NAME, createSession, sessionCookieOptions } from '@/lib/session';
import { safeInternalPath } from '@/lib/url';

export interface LoginState {
  error?: string;
}

/** Постоянное по времени сравнение строк (защита от timing-атак). */
function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) {
    // Сравниваем с самим собой, чтобы не «утекало» по времени, и возвращаем false.
    timingSafeEqual(bufA, bufA);
    return false;
  }
  return timingSafeEqual(bufA, bufB);
}

export async function loginAction(_prev: LoginState, formData: FormData): Promise<LoginState> {
  if (!isAuthConfigured()) {
    // Имена переменных — в серверный лог (не в UI: человекочитаемые тексты без «CRM»).
    console.error('[админ-панель] вход не настроен: нужны CRM_ADMIN_EMAIL / CRM_ADMIN_PASSWORD / CRM_SESSION_SECRET');
    return { error: 'Вход не настроен: не заданы учётные данные администратора (см. серверные переменные окружения).' };
  }

  const email = String(formData.get('email') ?? '').trim().toLowerCase();
  const password = String(formData.get('password') ?? '');
  const expectedEmail = (crmAdminEmail() ?? '').trim().toLowerCase();
  const expectedPassword = crmAdminPassword() ?? '';

  const emailOk = safeEqual(email, expectedEmail);
  const passwordOk = safeEqual(password, expectedPassword);
  if (!emailOk || !passwordOk) {
    return { error: 'Неверный email или пароль.' };
  }

  const token = await createSession(expectedEmail, Date.now());
  if (!token) {
    console.error('[админ-панель] сессия не создана: не задан CRM_SESSION_SECRET');
    return { error: 'Не удалось создать сессию: не задан секрет сессии на сервере.' };
  }

  const store = await cookies();
  store.set(COOKIE_NAME, token, sessionCookieOptions(process.env.NODE_ENV === 'production'));

  redirect(safeInternalPath(formData.get('next')));
}
