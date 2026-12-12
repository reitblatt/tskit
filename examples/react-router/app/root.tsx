import { suspendedBannerHtml } from '@tskit/ui';
import { eq } from 'drizzle-orm';
import type { ReactNode } from 'react';
import { Form, isRouteErrorResponse, Link, Links, Meta, Outlet, Scripts, useRouteLoaderData } from 'react-router';

import { users } from '../database/schema';
import type { Route } from './+types/root';
import { account, currentUser, services } from './.server/http';
import './app.css';
import { RawHtml } from './components/raw-html';
import { accountContext, userContext } from './context';

/** The session's user and a once-per-request read of their account state. */
export const middleware: Route.MiddlewareFunction[] = [
  async ({ request, context }) => {
    const { db, ts, sessions } = services(context);
    const userId = (await sessions.getSession(request.headers.get('cookie'))).get('userId');
    const user = userId ? ((await db.query.users.findFirst({ where: eq(users.id, userId) })) ?? null) : null;
    context.set(userContext, user);
    let me: ReturnType<typeof ts.me> | undefined;
    context.set(accountContext, () => (user ? (me ??= ts.me(ts.ref('user', user.id))) : Promise.resolve(null)));
  },
];

export async function loader({ request, context }: Route.LoaderArgs) {
  const user = currentUser(context);
  const me = await account(context);
  return {
    user: user && { id: user.id, username: user.username },
    me: me && { active: me.active, unread: me.unread },
    banner: me ? suspendedBannerHtml(me, { appealHref: '/account' }) : '',
    flash: new URL(request.url).searchParams.get('flash'),
  };
}

// The layout and the page are rendered from one request's account state (`accountContext`).
export const shouldRevalidate = () => true;

export function Layout({ children }: { children: ReactNode }) {
  const root = useRouteLoaderData<typeof loader>('root');
  const { user, me } = root ?? {};
  return (
    <html lang="en">
      <head>
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <meta name="tskit-base" content="/tskit" />
        <script type="module" src="/tskit/ui/elements.js" />
        <Meta />
        <Links />
      </head>
      <body>
        <header>
          <Link className="brand" to="/">
            tskit example
          </Link>
          {user && me ? (
            <>
              <Link to="/notifications" data-testid="nav-notifications">
                Notifications
                {me.unread ? (
                  <>
                    {' '}
                    <span className="badge" data-testid="unread-count">
                      {me.unread}
                    </span>
                  </>
                ) : null}
              </Link>
              <Link to="/me">My posts</Link>
              <Link to="/reports">My reports</Link>
              <Link to="/account">Account</Link>
              <span>
                <Link to={`/users/${user.username}`} data-testid="whoami">
                  @{user.username}
                </Link>
                {me.active ? null : (
                  <>
                    {' '}
                    <b data-testid="suspended-badge">(suspended)</b>
                  </>
                )}
              </span>
              <Form className="inline" method="post" action="/logout">
                <button className="link">Log out</button>
              </Form>
            </>
          ) : (
            <>
              <Link to="/login">Log in</Link> <Link to="/signup">Sign up</Link>
            </>
          )}
        </header>
        {root?.banner ? <RawHtml html={root.banner} /> : null}
        {root?.flash ? (
          <p className="flash" data-testid="flash">
            {root.flash}
          </p>
        ) : null}
        {children}
        <Scripts />
      </body>
    </html>
  );
}

export default function App() {
  return <Outlet />;
}

export const meta = () => [{ title: 'tskit example' }];

/** 404s, 403s and errors, inside the layout. */
export function ErrorBoundary({ error }: Route.ErrorBoundaryProps) {
  if (isRouteErrorResponse(error)) {
    return <p>{error.data?.message ?? (error.status === 404 ? 'Not found.' : error.statusText)}</p>;
  }
  console.error(error);
  return <p>Something went wrong.</p>;
}
