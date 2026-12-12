import { Shell } from '@/components/shell';

/** `forbidden()`: posting, commenting and editing while suspended. */
export default function Forbidden() {
  return (
    <Shell>
      <p>Your account is suspended.</p>
    </Shell>
  );
}
