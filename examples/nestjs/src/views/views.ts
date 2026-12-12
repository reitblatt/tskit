// Server-rendered HTML, deliberately plain. Trust & safety UI comes from @tskit/ui. The
// data-testids are the contract the shared E2E suite relies on (examples/shared/SPEC.md).
import type { AccountView, EnforcementView } from '@tskit/core';
import { elementHtml, esc, moderationNoticeHtml, reportButtonHtml, suspendedBannerHtml, uiScript, uploadStatusHtml } from '@tskit/ui';

import type { Comment } from '../entities/comment.entity.js';
import type { Post } from '../entities/post.entity.js';
import type { User } from '../entities/user.entity.js';

/** Posts and comments with their author loaded (`relations: { author: true }`). */
type WithAuthor<T> = T & { author: User };

const when = (d: Date) => d.toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' });

export function layout({ title, user, me, flash, body }: { title: string; user?: User; me: AccountView | null; flash?: string; body: string }) {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>${esc(title)} · tskit example</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
${uiScript()}
<style>
  body{font:15px/1.5 system-ui,sans-serif;max-width:760px;margin:0 auto;padding:0 16px;color:#1d2430}
  header{display:flex;gap:16px;align-items:center;border-bottom:1px solid #dde;padding:10px 0;margin-bottom:16px}
  header .brand{font-weight:700;margin-right:auto;text-decoration:none;color:inherit}
  a{color:#2557a7} .muted{color:#667} .small{font-size:13px}
  .card{border:1px solid #dde;border-radius:8px;padding:12px 14px;margin:10px 0}
  .card img{max-width:100%;border-radius:4px;display:block}
  .removed{background:#fafafa;color:#888;font-style:italic}
  .banner{background:#fff4e5;border:1px solid #f0c27b;border-radius:8px;padding:10px 14px;margin:10px 0}
  .flash{background:#e8f4ea;border:1px solid #9cc8a5;border-radius:8px;padding:8px 12px}
  form.inline{display:inline} button.link{background:none;border:none;color:#2557a7;padding:0;cursor:pointer;font:inherit}
  input[type=text],input[type=password],textarea{width:100%;box-sizing:border-box;padding:6px;font:inherit}
  textarea{min-height:70px} label{display:block;margin:8px 0 2px}
  .badge{background:#c33;color:#fff;border-radius:10px;padding:0 7px;font-size:12px}
  .actions{font-size:13px;display:flex;gap:12px;margin-top:6px;align-items:baseline}
</style></head>
<body>
<header>
  <a class="brand" href="/">tskit example</a>
  ${
    user && me
      ? `<a href="/notifications" data-testid="nav-notifications">Notifications${me.unread ? ` <span class="badge" data-testid="unread-count">${me.unread}</span>` : ''}</a>
         <a href="/me">My posts</a>
         <a href="/reports">My reports</a>
         <a href="/account">Account</a>
         <a href="/users/${esc(user.username)}" data-testid="whoami">@${esc(user.username)}</a>${me.active ? '' : ' <b data-testid="suspended-badge">(suspended)</b>'}
         <form class="inline" method="post" action="/logout"><button class="link">Log out</button></form>`
      : `<a href="/login">Log in</a> <a href="/signup">Sign up</a>`
  }
</header>
${user ? suspendedBannerHtml(me, { appealHref: '/account' }) : ''}
${flash ? `<p class="flash" data-testid="flash">${esc(flash)}</p>` : ''}
${body}
</body></html>`;
}

export function authForm({ mode, error }: { mode: 'signup' | 'login'; error?: string }) {
  const signup = mode === 'signup';
  return `<h1>${signup ? 'Sign up' : 'Log in'}</h1>
  ${error ? `<p class="banner" data-testid="form-error">${esc(error)}</p>` : ''}
  <form method="post" action="/${mode}" data-testid="${mode}-form">
    <label>Username <input type="text" name="username" required pattern="[A-Za-z0-9_\\-]{3,32}"></label>
    <label>Password <input type="password" name="password" required minlength="6"></label>
    ${signup ? '<label>Bio <input type="text" name="bio" maxlength="200"></label>' : ''}
    <p><button>${signup ? 'Sign up' : 'Log in'}</button></p>
  </form>`;
}

const removedNotice = (ref: string, owner: boolean) => moderationNoticeHtml({ ref, state: 'removed', owner }, { appealHref: '/account' });
const image = (p: Post) => (p.imageFile ? `<img src="/posts/${esc(p.id)}/image" alt="" data-testid="post-image">` : '');

function feedCard(p: WithAuthor<Post>) {
  return `<article class="card" data-testid="feed-post" data-id="${esc(p.id)}">
    <h2 style="margin:0"><a href="/posts/${esc(p.id)}">${esc(p.title)}</a></h2>
    <div class="muted small">by <a href="/users/${esc(p.author.username)}">@${esc(p.author.username)}</a> · ${when(p.createdAt)}${p.editedAt ? ' · edited' : ''}</div>
    ${image(p)}
    <p>${esc(p.body.slice(0, 200))}${p.body.length > 200 ? '…' : ''}</p>
  </article>`;
}

export function home({ user, active, posts }: { user?: User; active: boolean; posts: WithAuthor<Post>[] }) {
  const form = !user
    ? ''
    : active
      ? `<form class="card" method="post" action="/posts" enctype="multipart/form-data" data-testid="new-post-form">
          <label>Title <input type="text" name="title" required maxlength="140"></label>
          <label>Body <textarea name="body" required maxlength="5000"></textarea></label>
          <label>Image (optional) <input type="file" name="image" accept="image/png,image/jpeg,image/gif,image/webp"></label>
          <p><button data-testid="submit-post">Post</button></p>
        </form>`
      : '<p class="banner" data-testid="posting-suspended">Your account is suspended: you cannot post.</p>';
  return `${form}${posts.map(feedCard).join('') || '<p class="muted">No posts yet.</p>'}`;
}

/** A post the viewer may see: published, or their own (any status but deleted), or removed (placeholder). */
export function postPage({ user, active, post, comments }: { user?: User; active: boolean; post: WithAuthor<Post>; comments: WithAuthor<Comment>[] }) {
  const own = post.authorId === user?.id;
  let card;
  if (post.status === 'deleted') card = '<div class="card removed" data-testid="post-deleted">[deleted by author]</div>';
  else if (post.status === 'removed' && !own) card = `<div class="card removed" data-testid="post-removed">${removedNotice(`post:${post.id}`, false)}</div>`;
  else {
    card = `<article class="card ${post.status === 'removed' ? 'removed' : ''}" data-testid="post" data-id="${esc(post.id)}" data-status="${esc(post.status)}">
    ${post.status === 'removed' ? `<div data-testid="post-removed-own">${removedNotice(`post:${post.id}`, true)}</div>` : ''}
    ${own && (post.status === 'held' || post.status === 'blocked') ? uploadStatusHtml({ ref: `post:${post.id}`, state: post.status, owner: true }) : ''}
    <h1 style="margin:0">${esc(post.title)}</h1>
    <div class="muted small">by <a href="/users/${esc(post.author.username)}">@${esc(post.author.username)}</a> · ${when(post.createdAt)}${post.editedAt ? ' · edited' : ''}</div>
    ${image(post)}
    <p data-testid="post-body">${esc(post.body)}</p>
    ${
      user
        ? `<div class="actions">${
            own
              ? `${post.status === 'published' ? `<a href="/posts/${esc(post.id)}/edit">Edit</a>` : ''}
                 <form class="inline" method="post" action="/posts/${esc(post.id)}/delete"><button class="link">Delete</button></form>`
              : post.status === 'published'
                ? reportButtonHtml(`post:${post.id}`)
                : ''
          }</div>`
        : ''
    }
  </article>`;
  }
  const commentCards = comments
    .map((c) => {
      const mine = c.authorId === user?.id;
      if (c.status === 'deleted') return `<div class="card removed" id="${esc(c.id)}" data-testid="comment-deleted">[deleted]</div>`;
      if (c.status === 'removed' && !mine) return `<div class="card removed" id="${esc(c.id)}" data-testid="comment-removed">${removedNotice(`comment:${c.id}`, false)}</div>`;
      return `<div class="card ${c.status === 'removed' ? 'removed' : ''}" id="${esc(c.id)}" data-testid="comment" data-id="${esc(c.id)}">
        ${c.status === 'removed' ? removedNotice(`comment:${c.id}`, true) : ''}
        <div class="muted small"><a href="/users/${esc(c.author.username)}">@${esc(c.author.username)}</a> · ${when(c.createdAt)}</div>
        <div data-testid="comment-body">${esc(c.body)}</div>
        ${
          user
            ? `<div class="actions">${
                mine ? `<form class="inline" method="post" action="/comments/${esc(c.id)}/delete"><button class="link">Delete</button></form>` : reportButtonHtml(`comment:${c.id}`)
              }</div>`
            : ''
        }
      </div>`;
    })
    .join('');
  const commentForm =
    user && active && post.status === 'published'
      ? `<form method="post" action="/posts/${esc(post.id)}/comments">
          <label>Add a comment <textarea name="body" required maxlength="2000"></textarea></label>
          <p><button data-testid="submit-comment">Comment</button></p></form>`
      : '';
  return `${card}<h3>Comments</h3>${commentCards}${commentForm}`;
}

export const notAvailable = () => '<p data-testid="not-available">This post is not available.</p>';

export function editPostForm({ post }: { post: Post }) {
  return `<h1>Edit post</h1><form method="post" action="/posts/${esc(post.id)}/edit">
    <label>Title <input type="text" name="title" required value="${esc(post.title)}"></label>
    <label>Body <textarea name="body" required>${esc(post.body)}</textarea></label>
    <p><button>Save</button></p></form>`;
}

export function profile({ user, profileUser, posts }: { user?: User; profileUser: User; posts: WithAuthor<Post>[] }) {
  return `<h1>@${esc(profileUser.username)}</h1>
    ${profileUser.suspendedAt ? '<p class="banner" data-testid="profile-suspended">This account is suspended.</p>' : ''}
    <p>${esc(profileUser.bio)}</p>
    <p class="muted small">Joined ${when(profileUser.createdAt)}</p>
    ${user && user.id !== profileUser.id ? `<div>${reportButtonHtml(`user:${profileUser.id}`, { heading: `Report @${profileUser.username}` })}</div>` : ''}
    <h3>Posts</h3>${posts.map(feedCard).join('') || '<p class="muted">None.</p>'}`;
}

/** `decisions`: post id → the moderation decision its author can appeal, or has appealed. */
export function myPosts({ posts, decisions }: { posts: Post[]; decisions: Map<string, EnforcementView | undefined> }) {
  if (!posts.length) return '<h1>My posts</h1><p class="muted">You have not posted anything yet.</p>';
  return `<h1>My posts</h1>${posts
    .map((p) => {
      const decision = decisions.get(p.id);
      return `<div class="card" data-testid="my-post" data-id="${esc(p.id)}" data-status="${esc(p.status)}">
      <a href="/posts/${esc(p.id)}">${esc(p.title)}</a>
      ${image(p)}
      ${uploadStatusHtml({ ref: `post:${p.id}`, state: p.status, owner: true })}
      ${decision ? elementHtml('ts-appeal-form', { enforcement: decision.id }) : ''}
      <form method="post" action="/posts/${esc(p.id)}/delete"><button data-testid="delete">Delete</button></form>
    </div>`;
    })
    .join('')}`;
}

export const myReports = () => `<h1>My reports</h1>${elementHtml('ts-my-reports')}`;
export const notificationsPage = () => `<h1>Notifications</h1>${elementHtml('ts-notifications', { 'mark-read': true, 'empty-text': 'No notifications.' })}`;
export const accountPage = () => `<h1>Account</h1><h3>Moderation decisions about you</h3>${elementHtml('ts-appeal-form', { 'empty-text': 'None. Keep it up!' })}`;
