import { elementHtml } from '@tskit/ui/html';
import { redirect } from 'next/navigation';

import { RawHtml } from '@/components/raw-html';
import { Shell } from '@/components/shell';
import type { SearchParams } from '@/lib/pages';
import { currentUser } from '@/lib/session';

export const metadata = { title: 'Account' };

/** A @tskit/ui element talking to /tskit/api. */
export default async function AccountPage({ searchParams }: { searchParams: SearchParams }) {
  if (!(await currentUser())) redirect('/login');
  return (
    <Shell flash={(await searchParams).flash}>
      <h1>Account</h1>
      <h3>Moderation decisions about you</h3>
      <RawHtml html={elementHtml('ts-appeal-form', { 'empty-text': 'None. Keep it up!' })} />
    </Shell>
  );
}
