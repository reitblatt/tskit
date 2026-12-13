// The app under test: tskitHandle in `sequence`, between a session hook and one that marks the
// responses it sees. `globalThis.tskitTest` is the test's TrustSafety. `__TSKIT_BASE__` is
// `{paths.base}/tskit`.
import { sequence } from '@sveltejs/kit/hooks';
import { tskitHandle } from '@tskit/sveltekit';

const ts = () => globalThis.tskitTest;
const getUser = (event) => {
  if (event.locals.user?.id === 'throw') throw new Error('session store down');
  return event.locals.user;
};

export const handle = sequence(
  async ({ event, resolve }) => {
    const id = event.request.headers.get('x-user');
    event.locals.user = id ? { id } : null;
    // A hook that reads the body before tskitHandle does.
    if (event.request.headers.has('x-read-body')) await event.request.text();
    return resolve(event);
  },
  tskitHandle(ts, { getUser, basePath: __TSKIT_BASE__ }),
  tskitHandle(ts, { getUser, basePath: '/mod/' }),
  async ({ event, resolve }) => {
    const res = await resolve(event);
    res.headers.set('x-after', '1');
    return res;
  },
);
