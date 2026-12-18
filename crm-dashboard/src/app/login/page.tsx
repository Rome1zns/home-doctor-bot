import LoginForm from '@/components/LoginForm';
import { safeInternalPath } from '@/lib/url';

export const metadata = { title: 'Вход — Домашний Доктор' };

export default async function LoginPage({
  searchParams,
}: {
  searchParams: Promise<{ next?: string }>;
}) {
  const { next } = await searchParams;
  const safeNext = safeInternalPath(next);

  return (
    <main className="login-wrap">
      <div className="login-card">
        <h1>
          Админ-панель <span style={{ color: 'var(--primary)' }}>Домашний&nbsp;Доктор</span>
        </h1>
        <p>Вход для владельца и консультанта</p>
        <LoginForm next={safeNext} />
      </div>
    </main>
  );
}
