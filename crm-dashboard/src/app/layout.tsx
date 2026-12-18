import type { Metadata } from 'next';
import './globals.css';

export const metadata: Metadata = {
  title: 'Админ-панель — Домашний Доктор',
  description: 'Дашборд бота аптеки: обращения, воронка, конверсия, эскалации.',
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="ru">
      <body>{children}</body>
    </html>
  );
}
