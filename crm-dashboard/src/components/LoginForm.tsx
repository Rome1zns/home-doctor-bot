'use client';

import { useActionState } from 'react';
import { loginAction, type LoginState } from '@/app/login/actions';

const initialState: LoginState = {};

export default function LoginForm({ next }: { next: string }) {
  const [state, formAction, pending] = useActionState(loginAction, initialState);

  return (
    <form action={formAction}>
      {state.error ? <div className="form-error">{state.error}</div> : null}
      <input type="hidden" name="next" value={next} />
      <div className="field">
        <label htmlFor="email">Логин</label>
        <input id="email" name="email" type="text" autoComplete="username" required />
      </div>
      <div className="field">
        <label htmlFor="password">Пароль</label>
        <input
          id="password"
          name="password"
          type="password"
          autoComplete="current-password"
          required
        />
      </div>
      <button className="btn-primary" type="submit" disabled={pending}>
        {pending ? 'Вход…' : 'Войти'}
      </button>
    </form>
  );
}
