'use client';
import { useActionState } from 'react';

import type { FormState } from '@/app/actions';

export function AuthForm({ mode, action }: { mode: 'signup' | 'login'; action: (prev: FormState, form: FormData) => Promise<FormState> }) {
  const [state, formAction, pending] = useActionState(action, undefined);
  const signup = mode === 'signup';
  return (
    <>
      <h1>{signup ? 'Sign up' : 'Log in'}</h1>
      {state?.error ? (
        <p className="banner" data-testid="form-error">
          {state.error}
        </p>
      ) : null}
      <form action={formAction} data-testid={`${mode}-form`}>
        <label>
          Username <input type="text" name="username" required pattern="[A-Za-z0-9_\-]{3,32}" />
        </label>
        <label>
          Password <input type="password" name="password" required minLength={6} />
        </label>
        {signup ? (
          <label>
            Bio <input type="text" name="bio" maxLength={200} />
          </label>
        ) : null}
        <p>
          <button disabled={pending}>{signup ? 'Sign up' : 'Log in'}</button>
        </p>
      </form>
    </>
  );
}
