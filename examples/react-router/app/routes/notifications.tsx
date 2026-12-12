import { elementHtml } from '@tskit/ui';

import { requireUser } from '../.server/http';
import { RawHtml } from '../components/raw-html';
import type { Route } from './+types/notifications';

export const meta = () => [{ title: 'Notifications · tskit example' }];

// A @tskit/ui element that loads its data from /tskit/api.
export function loader({ context }: Route.LoaderArgs) {
  requireUser(context);
  return { html: elementHtml('ts-notifications', { 'mark-read': true, 'empty-text': 'No notifications.' }) };
}

export default function Notifications({ loaderData }: Route.ComponentProps) {
  return (
    <>
      <h1>Notifications</h1>
      <RawHtml html={loaderData.html} />
    </>
  );
}
