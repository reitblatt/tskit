// Server-rendered HTML with Hono's `html` helper (values are escaped; `raw` marks trusted markup).
// Trust & safety UI comes from @tskit/ui, whose helpers return HTML strings. The data-testids are
// the contract the shared E2E suite relies on (examples/shared/SPEC.md).
import { elementHtml, moderationNoticeHtml, reportButtonHtml, suspendedBannerHtml, uiScript, uploadStatusHtml } from '@tskit/ui';
import { html, raw } from 'hono/html';

const when = (iso) => new Date(iso).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' });

const CSS = raw(`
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
`);

export function layout({ title, user, me, flash, body }) {
  return html`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>${title} · tskit example</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
${raw(uiScript())}
<style>${CSS}</style></head>
<body>
<header>
  <a class="brand" href="/">tskit example</a>
  ${
    user
      ? html`<a href="/notifications" data-testid="nav-notifications">Notifications${me.unread ? html` <span class="badge" data-testid="unread-count">${me.unread}</span>` : ''}</a>
         <a href="/me">My posts</a>
         <a href="/reports">My reports</a>
         <a href="/account">Account</a>
         <a href="/users/${user.username}" data-testid="whoami">@${user.username}</a>${me.active ? '' : html` <b data-testid="suspended-badge">(suspended)</b>`}
         <form class="inline" method="post" action="/logout"><button class="link">Log out</button></form>`
      : html`<a href="/login">Log in</a> <a href="/signup">Sign up</a>`
  }
</header>
${user ? raw(suspendedBannerHtml(me, { appealHref: '/account' })) : ''}
${flash ? html`<p class="flash" data-testid="flash">${flash}</p>` : ''}
${body}
</body></html>`;
}

export function authForm({ mode, error }) {
  const signup = mode === 'signup';
  return html`<h1>${signup ? 'Sign up' : 'Log in'}</h1>
  ${error ? html`<p class="banner" data-testid="form-error">${error}</p>` : ''}
  <form method="post" action="/${mode}" data-testid="${mode}-form">
    <label>Username <input type="text" name="username" required pattern="[A-Za-z0-9_\\-]{3,32}"></label>
    <label>Password <input type="password" name="password" required minlength="6"></label>
    ${signup ? html`<label>Bio <input type="text" name="bio" maxlength="200"></label>` : ''}
    <p><button>${signup ? 'Sign up' : 'Log in'}</button></p>
  </form>`;
}

const removedNotice = (ref, owner) => raw(moderationNoticeHtml({ ref, state: 'removed', owner }, { appealHref: '/account' }));
const image = (p) => (p.imageFile ? html`<img src="/posts/${p.id}/image" alt="" data-testid="post-image">` : '');

function feedCard(p) {
  return html`<article class="card" data-testid="feed-post" data-id="${p.id}">
    <h2 style="margin:0"><a href="/posts/${p.id}">${p.title}</a></h2>
    <div class="muted small">by <a href="/users/${p.username}">@${p.username}</a> · ${when(p.createdAt)}${p.editedAt ? ' · edited' : ''}</div>
    ${image(p)}
    <p>${p.body.slice(0, 200)}${p.body.length > 200 ? '…' : ''}</p>
  </article>`;
}

export function home({ user, active, posts }) {
  const form = !user
    ? ''
    : active
      ? html`<form class="card" method="post" action="/posts" enctype="multipart/form-data" data-testid="new-post-form">
          <label>Title <input type="text" name="title" required maxlength="140"></label>
          <label>Body <textarea name="body" required maxlength="5000"></textarea></label>
          <label>Image (optional) <input type="file" name="image" accept="image/png,image/jpeg,image/gif,image/webp"></label>
          <p><button data-testid="submit-post">Post</button></p>
        </form>`
      : html`<p class="banner" data-testid="posting-suspended">Your account is suspended: you cannot post.</p>`;
  return html`${form}${posts.length ? posts.map(feedCard) : html`<p class="muted">No posts yet.</p>`}`;
}

function postCard({ user, post }) {
  const own = post.authorId === user?.id;
  if (post.status === 'deleted') return html`<div class="card removed" data-testid="post-deleted">[deleted by author]</div>`;
  if (post.status === 'removed' && !own) return html`<div class="card removed" data-testid="post-removed">${removedNotice(`post:${post.id}`, false)}</div>`;
  const actions = !user
    ? ''
    : own
      ? html`${post.status === 'published' ? html`<a href="/posts/${post.id}/edit">Edit</a>` : ''}
          <form class="inline" method="post" action="/posts/${post.id}/delete"><button class="link">Delete</button></form>`
      : post.status === 'published'
        ? raw(reportButtonHtml(`post:${post.id}`))
        : '';
  return html`<article class="card ${post.status === 'removed' ? 'removed' : ''}" data-testid="post" data-id="${post.id}" data-status="${post.status}">
    ${post.status === 'removed' ? html`<div data-testid="post-removed-own">${removedNotice(`post:${post.id}`, true)}</div>` : ''}
    ${own && (post.status === 'held' || post.status === 'blocked') ? raw(uploadStatusHtml({ ref: `post:${post.id}`, state: post.status, owner: true })) : ''}
    <h1 style="margin:0">${post.title}</h1>
    <div class="muted small">by <a href="/users/${post.username}">@${post.username}</a> · ${when(post.createdAt)}${post.editedAt ? ' · edited' : ''}</div>
    ${image(post)}
    <p data-testid="post-body">${post.body}</p>
    ${user ? html`<div class="actions">${actions}</div>` : ''}
  </article>`;
}

function commentCard({ user, c }) {
  const mine = c.authorId === user?.id;
  if (c.status === 'deleted') return html`<div class="card removed" id="${c.id}" data-testid="comment-deleted">[deleted]</div>`;
  if (c.status === 'removed' && !mine) return html`<div class="card removed" id="${c.id}" data-testid="comment-removed">${removedNotice(`comment:${c.id}`, false)}</div>`;
  const actions = mine
    ? html`<form class="inline" method="post" action="/comments/${c.id}/delete"><button class="link">Delete</button></form>`
    : raw(reportButtonHtml(`comment:${c.id}`));
  return html`<div class="card ${c.status === 'removed' ? 'removed' : ''}" id="${c.id}" data-testid="comment" data-id="${c.id}">
    ${c.status === 'removed' ? removedNotice(`comment:${c.id}`, true) : ''}
    <div class="muted small"><a href="/users/${c.username}">@${c.username}</a> · ${when(c.createdAt)}</div>
    <div data-testid="comment-body">${c.body}</div>
    ${user ? html`<div class="actions">${actions}</div>` : ''}
  </div>`;
}

/** A post the viewer may see: published, or their own (any status but deleted), or removed (placeholder). */
export function postPage({ user, active, post, comments }) {
  const commentForm =
    user && active && post.status === 'published'
      ? html`<form method="post" action="/posts/${post.id}/comments">
          <label>Add a comment <textarea name="body" required maxlength="2000"></textarea></label>
          <p><button data-testid="submit-comment">Comment</button></p></form>`
      : '';
  return html`${postCard({ user, post })}<h3>Comments</h3>${comments.map((c) => commentCard({ user, c }))}${commentForm}`;
}

export const notAvailable = () => html`<p data-testid="not-available">This post is not available.</p>`;
export const notFound = (what = 'Not found.') => html`<p>${what}</p>`;
export const suspended = () => html`<p>Your account is suspended.</p>`;

export function editPostForm({ post }) {
  return html`<h1>Edit post</h1><form method="post" action="/posts/${post.id}/edit">
    <label>Title <input type="text" name="title" required value="${post.title}"></label>
    <label>Body <textarea name="body" required>${post.body}</textarea></label>
    <p><button>Save</button></p></form>`;
}

export function profile({ user, profileUser, posts }) {
  return html`<h1>@${profileUser.username}</h1>
    ${profileUser.suspendedAt ? html`<p class="banner" data-testid="profile-suspended">This account is suspended.</p>` : ''}
    <p>${profileUser.bio}</p>
    <p class="muted small">Joined ${when(profileUser.createdAt)}</p>
    ${user && user.id !== profileUser.id ? html`<div>${raw(reportButtonHtml(`user:${profileUser.id}`, { heading: `Report @${profileUser.username}` }))}</div>` : ''}
    <h3>Posts</h3>${posts.length ? posts.map(feedCard) : html`<p class="muted">None.</p>`}`;
}

/** `decisions`: post id → the moderation decision its author can appeal, or has appealed. */
export function myPosts({ posts, decisions }) {
  if (!posts.length) return html`<h1>My posts</h1><p class="muted">You have not posted anything yet.</p>`;
  return html`<h1>My posts</h1>${posts.map((p) => {
    const decision = decisions.get(p.id);
    return html`<div class="card" data-testid="my-post" data-id="${p.id}" data-status="${p.status}">
      <a href="/posts/${p.id}">${p.title}</a>
      ${image(p)}
      ${raw(uploadStatusHtml({ ref: `post:${p.id}`, state: p.status, owner: true }))}
      ${decision ? raw(elementHtml('ts-appeal-form', { enforcement: decision.id })) : ''}
      <form method="post" action="/posts/${p.id}/delete"><button data-testid="delete">Delete</button></form>
    </div>`;
  })}`;
}

export const myReports = () => html`<h1>My reports</h1>${raw(elementHtml('ts-my-reports'))}`;
export const notificationsPage = () => html`<h1>Notifications</h1>${raw(elementHtml('ts-notifications', { 'mark-read': true, 'empty-text': 'No notifications.' }))}`;
export const accountPage = () => html`<h1>Account</h1><h3>Moderation decisions about you</h3>${raw(elementHtml('ts-appeal-form', { 'empty-text': 'None. Keep it up!' }))}`;
