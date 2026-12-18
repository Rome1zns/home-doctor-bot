'use client';

import { useEffect } from 'react';
import { useRouter } from 'next/navigation';

// Подписка на SSE-мост: на каждое реальное именованное событие делаем (дебаунс) router.refresh()
// — сервер заново читает актуальное состояние из БД («снапшот»), поэтому пропуски при разрыве
// соединения самозалечиваются. Если EventSource недоступен или рвётся — переходим на поллинг.
//
// eventNames ДОЛЖЕН быть стабильной ссылкой (объявляйте константой вне компонента),
// иначе эффект будет пересоздавать подключение на каждый рендер.
//
// Защита от reconnect-шторма:
//   - failures НЕ сбрасываем в onopen сразу. Пустой/мгновенно закрывающийся поток (демо-режим
//     с финитным 'nostream') иначе колебал бы failures 0↔1 и никогда не доходил до порога
//     поллинга → бесконечные переподключения каждые ~3с. Сбрасываем только если соединение
//     ПРОЖИЛО дольше STABLE_MS или доставило реальное именованное событие.
//   - событие 'nostream' (Supabase не настроен на сервере) → сразу уходим в поллинг без
//     переподключений: поток конечен по своей природе.
//   - после порога ошибок закрываем EventSource и держим поллинг (бэк-офф/потолок попыток).
export function useStreamRefresh(url: string, eventNames: readonly string[]): void {
  const router = useRouter();

  useEffect(() => {
    const STABLE_MS = 10_000; // соединение считается «живым» после стольких мс без ошибки
    const MAX_FAILURES = 3; // после стольких ошибок — фолбэк на поллинг, EventSource закрываем

    let stopped = false;
    let es: EventSource | null = null;
    let poll: ReturnType<typeof setInterval> | null = null;
    let debounce: ReturnType<typeof setTimeout> | null = null;
    let stableTimer: ReturnType<typeof setTimeout> | null = null;
    let failures = 0;

    const refresh = (): void => {
      if (stopped) return;
      if (debounce) clearTimeout(debounce);
      debounce = setTimeout(() => {
        if (!stopped) router.refresh();
      }, 250);
    };
    const startPoll = (): void => {
      if (!poll && !stopped) poll = setInterval(refresh, 15_000);
    };
    const stopPoll = (): void => {
      if (poll) {
        clearInterval(poll);
        poll = null;
      }
    };
    const clearStableTimer = (): void => {
      if (stableTimer) {
        clearTimeout(stableTimer);
        stableTimer = null;
      }
    };
    // Закрыть поток окончательно и перейти на поллинг (без авто-переподключений EventSource).
    const fallbackToPoll = (): void => {
      clearStableTimer();
      es?.close();
      es = null;
      startPoll();
    };

    if (typeof EventSource === 'undefined') {
      startPoll();
      return () => {
        stopped = true;
        stopPoll();
      };
    }

    es = new EventSource(url); // cookie уходит автоматически (same-origin)
    es.onopen = () => {
      stopPoll();
      // НЕ сбрасываем failures сразу: ждём, что соединение проживёт STABLE_MS. Тогда это
      // действительно стабильный поток, а не мгновенно закрывающийся (демо/ошибка).
      clearStableTimer();
      stableTimer = setTimeout(() => {
        if (!stopped) failures = 0;
      }, STABLE_MS);
      refresh(); // снапшот текущего состояния при (пере)подключении
    };
    // Демо-режим: сервер шлёт финитный 'nostream' и закрывает поток. Переподключаться смысла
    // нет — сразу и навсегда уходим в поллинг.
    es.addEventListener('nostream', () => {
      if (stopped) return;
      fallbackToPoll();
    });
    for (const name of eventNames) {
      es.addEventListener(name, () => {
        if (stopped) return;
        failures = 0; // реальное именованное событие = поток рабочий
        refresh();
      });
    }
    es.onerror = () => {
      if (stopped) return;
      clearStableTimer();
      // EventSource пытается переподключаться сам; после серии ошибок берём контроль:
      // закрываем поток и держим поллинг, чтобы не было reconnect-шторма.
      failures += 1;
      if (failures >= MAX_FAILURES) fallbackToPoll();
    };

    return () => {
      stopped = true;
      stopPoll();
      clearStableTimer();
      if (debounce) clearTimeout(debounce);
      es?.close();
    };
  }, [url, router, eventNames]);
}
