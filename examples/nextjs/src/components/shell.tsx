import { suspendedBannerHtml } from '@/lib/ui';
import Link from 'next/link';
import type { ReactNode } from 'react';

import { logout } from '@/app/actions';
import { currentUser } from '@/lib/session';
import { tskit, userRef } from '@/lib/tskit';

import { RawHtml } from './raw-html';

/** Every page's header, suspension banner and flash message (`?flash=`). */
export async function Shell({ flash, children }: { flash?: string | string[]; children: ReactNode }) {
  const user = await currentUser();
  const me = user ? await (await tskit()).me(userRef(user.id)) : null;
  const message = Array.isArray(flash) ? flash[0] : flash;
  return (
    <>
      <header>
        <Link className="brand" href="/">
          tskit example
        </Link>
        {user && me ? (
          <>
            <Link href="/notifications" data-testid="nav-notifications">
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
            <Link href="/me">My posts</Link>
            <Link href="/reports">My reports</Link>
            <Link href="/account">Account</Link>
            <span>
              <Link href={`/users/${user.username}`} data-testid="whoami">
                @{user.username}
              </Link>
              {me.active ? null : (
                <>
                  {' '}
                  <b data-testid="suspended-badge">(suspended)</b>
                </>
              )}
            </span>
            <form className="inline" action={logout}>
              <button className="link">Log out</button>
            </form>
          </>
        ) : (
          <>
            <Link href="/login">Log in</Link> <Link href="/signup">Sign up</Link>
          </>
        )}
      </header>
      {user && me ? <RawHtml html={suspendedBannerHtml(me, { appealHref: '/account' })} /> : null}
      {message ? (
        <p className="flash" data-testid="flash">
          {message}
        </p>
      ) : null}
      {children}
    </>
  );
}
