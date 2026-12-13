import { reportButtonHtml } from '@tskit/ui/html';
import { notFound } from 'next/navigation';

import { FeedCard, when } from '@/components/post-card';
import { RawHtml } from '@/components/raw-html';
import { Shell } from '@/components/shell';
import { prisma } from '@/lib/db';
import type { SearchParams } from '@/lib/pages';
import { publishedPosts } from '@/lib/posts';
import { currentUser } from '@/lib/session';

type Props = { params: Promise<{ username: string }>; searchParams: SearchParams };

export async function generateMetadata({ params }: Props) {
  return { title: `@${(await params).username}` };
}

export default async function Profile({ params, searchParams }: Props) {
  const user = await currentUser();
  const profileUser = await prisma.user.findUnique({ where: { username: (await params).username } });
  if (!profileUser) notFound();
  const posts = await publishedPosts({ authorId: profileUser.id });
  return (
    <Shell flash={(await searchParams).flash}>
      <h1>@{profileUser.username}</h1>
      {profileUser.suspendedAt ? (
        <p className="banner" data-testid="profile-suspended">
          This account is suspended.
        </p>
      ) : null}
      <p>{profileUser.bio}</p>
      <p className="muted small">Joined {when(profileUser.createdAt)}</p>
      {user && user.id !== profileUser.id ? <RawHtml html={reportButtonHtml(`user:${profileUser.id}`, { heading: `Report @${profileUser.username}` })} /> : null}
      <h3>Posts</h3>
      {posts.length ? posts.map((p) => <FeedCard key={p.id} post={p} />) : <p className="muted">None.</p>}
    </Shell>
  );
}
