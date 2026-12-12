import { login } from '@/app/actions';
import { AuthForm } from '@/components/auth-form';
import { Shell } from '@/components/shell';

export const metadata = { title: 'Log in' };

export default function LoginPage() {
  return (
    <Shell>
      <AuthForm mode="login" action={login} />
    </Shell>
  );
}
