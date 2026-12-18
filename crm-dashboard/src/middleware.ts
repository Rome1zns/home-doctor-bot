// Защита дашборда: без валидной сессии любой роут (кроме /login и статики) уводит
// на вход; для /api/* возвращаем 401 JSON. Подпись cookie проверяется через Web Crypto.

import { NextResponse, type NextRequest } from 'next/server';
import { COOKIE_NAME, verifySession } from './lib/session';

export async function middleware(req: NextRequest): Promise<NextResponse> {
  const { pathname } = req.nextUrl;

  const token = req.cookies.get(COOKIE_NAME)?.value;
  const session = token ? await verifySession(token, Date.now()) : null;

  if (session) return NextResponse.next();

  if (pathname.startsWith('/api/')) {
    return NextResponse.json({ error: 'unauthorized' }, { status: 401 });
  }

  const loginUrl = req.nextUrl.clone();
  loginUrl.pathname = '/login';
  loginUrl.search = '';
  if (pathname !== '/') loginUrl.searchParams.set('next', pathname);
  return NextResponse.redirect(loginUrl);
}

export const config = {
  // Защищаем всё, кроме страницы входа, статики Next и файлов с расширением.
  // Расширение исключаем ТОЛЬКО в последнем сегменте пути (`[^/]+\.[^/]+$`), а не любую
  // точку где-либо в pathname — иначе из-под middleware (а значит из-под auth) выпадали бы
  // обычные роуты страниц с точкой в URL.
  matcher: ['/((?!login|_next/static|_next/image|favicon.ico|.*/[^/]+\\.[^/]+$|[^/]+\\.[^/]+$).*)'],
};
