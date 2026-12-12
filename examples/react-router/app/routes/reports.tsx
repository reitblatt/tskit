import { elementHtml } from '@tskit/ui';

import { requireUser } from '../.server/http';
import { RawHtml } from '../components/raw-html';
import type { Route } from './+types/reports';

export const meta = () => [{ title: 'My reports · tskit example' }];

// A @tskit/ui element that loads its data from /tskit/api.
export function loader({ context }: Route.LoaderArgs) {
  requireUser(context);
  return { html: elementHtml('ts-my-reports') };
}

export default function Myreports({ loaderData }: Route.ComponentProps) {
  return (
    <>
      <h1>My reports</h1>
      <RawHtml html={loaderData.html} />
    </>
  );
}
