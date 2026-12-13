import { elementHtml } from '@tskit/ui/html';
import { redirect } from 'next/navigation';

import { RawHtml } from '@/components/raw-html';
import { Shell } from '@/components/shell';
import type { SearchParams } from '@/lib/pages';
import { currentUser } from '@/lib/session';

export const metadata = { title: 'Notifications' };

/** A @tskit/ui element talking to /tskit/api. */
export default async function NotificationsPage({ searchParams }: { searchParams: SearchParams }) {
  if (!(await currentUser())) redirect('/login');
  return (
    <Shell flash={(await searchParams).flash}>
      <h1>Notifications</h1>
      <RawHtml html={elementHtml('ts-notifications', { 'mark-read': true, 'empty-text': 'No notifications.' })} />
    </Shell>
  );
}
