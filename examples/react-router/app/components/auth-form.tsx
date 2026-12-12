import { Form } from 'react-router';

export function AuthForm({ mode, error }: { mode: 'signup' | 'login'; error?: string }) {
  const signup = mode === 'signup';
  return (
    <>
      <h1>{signup ? 'Sign up' : 'Log in'}</h1>
      {error ? (
        <p className="banner" data-testid="form-error">
          {error}
        </p>
      ) : null}
      <Form method="post" data-testid={`${mode}-form`}>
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
          <button>{signup ? 'Sign up' : 'Log in'}</button>
        </p>
      </Form>
    </>
  );
}
