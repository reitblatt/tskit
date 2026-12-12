import { signup } from '@/app/actions';
import { AuthForm } from '@/components/auth-form';
import { Shell } from '@/components/shell';

export const metadata = { title: 'Sign up' };

export default function SignupPage() {
  return (
    <Shell>
      <AuthForm mode="signup" action={signup} />
    </Shell>
  );
}
