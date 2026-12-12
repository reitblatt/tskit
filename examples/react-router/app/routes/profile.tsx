import { reportButtonHtml } from '@tskit/ui';
import { and, desc, eq } from 'drizzle-orm';

import { posts, users } from '../../database/schema';
import { currentUser, notFound, services } from '../.server/http';
import { postsWithAuthor, postView } from '../.server/queries';
import { PostCard, when } from '../components/post-card';
import { RawHtml } from '../components/raw-html';
import type { Route } from './+types/profile';

export const meta = ({ params }: Route.MetaArgs) => [{ title: `@${params.username} · tskit example` }];

export async function loader({ params, context }: Route.LoaderArgs) {
  const { db } = services(context);
  const profile = await db.query.users.findFirst({ where: eq(users.username, params.username) });
  if (!profile) throw notFound('No such user.');
  const user = currentUser(context);
  return {
    profile: { username: profile.username, bio: profile.bio, createdAt: profile.createdAt, suspended: Boolean(profile.suspendedAt) },
    report: user && user.id !== profile.id ? reportButtonHtml(`user:${profile.id}`, { heading: `Report @${profile.username}` }) : '',
    posts: (
      await postsWithAuthor(db)
        .where(and(eq(posts.authorId, profile.id), eq(posts.status, 'published')))
        .orderBy(desc(posts.createdAt))
    ).map(postView),
  };
}

export default function Profile({ loaderData: { profile, report, posts } }: Route.ComponentProps) {
  return (
    <>
      <h1>@{profile.username}</h1>
      {profile.suspended ? (
        <p className="banner" data-testid="profile-suspended">
          This account is suspended.
        </p>
      ) : null}
      <p>{profile.bio}</p>
      <p className="muted small">Joined {when(profile.createdAt)}</p>
      {report ? <RawHtml html={report} /> : null}
      <h3>Posts</h3>
      {posts.length ? posts.map((p) => <PostCard key={p.id} post={p} />) : <p className="muted">None.</p>}
    </>
  );
}
