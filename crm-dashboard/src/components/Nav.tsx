'use client';

import { usePathname } from 'next/navigation';
import Link from 'next/link';

const LINKS = [
  { href: '/', label: 'Обзор' },
  { href: '/conversations', label: 'Диалоги' },
  { href: '/broadcast', label: 'Рассылка' },
  { href: '/settings', label: 'Консультант' },
];

export default function Nav() {
  const pathname = usePathname();
  return (
    <header className="app-header">
      <div className="app-header__inner">
        <div className="brand">
          Домашний <span>Доктор</span>
        </div>
        <nav className="nav">
          {LINKS.map((l) => {
            const active = l.href === '/' ? pathname === '/' : pathname.startsWith(l.href);
            return (
              <Link key={l.href} href={l.href} className={active ? 'active' : ''}>
                {l.label}
              </Link>
            );
          })}
        </nav>
        <div className="header-spacer" />
        <form action="/api/logout" method="post">
          <button className="logout-btn" type="submit">
            Выйти
          </button>
        </form>
      </div>
    </header>
  );
}
