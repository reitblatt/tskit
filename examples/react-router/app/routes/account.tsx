import { elementHtml } from '@tskit/ui';

import { requireUser } from '../.server/http';
import { RawHtml } from '../components/raw-html';
import type { Route } from './+types/account';

export const meta = () => [{ title: 'Account · tskit example' }];

// A @tskit/ui element that loads its data from /tskit/api.
export function loader({ context }: Route.LoaderArgs) {
  requireUser(context);
  return { html: elementHtml('ts-appeal-form', { 'empty-text': 'None. Keep it up!' }) };
}

export default function Account({ loaderData }: Route.ComponentProps) {
  return (
    <>
      <h1>Account</h1>
      <h3>Moderation decisions about you</h3>
      <RawHtml html={loaderData.html} />
    </>
  );
}
