// Server-rendered HTML. Deliberately plain. Trust & safety UI comes from @tskit/ui.
import { elementHtml, moderationNoticeHtml, reportButtonHtml, suspendedBannerHtml, uiScript } from '@tskit/ui';

export const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

const ago = (iso) => new Date(iso).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' });

export function layout({ title, user, me, flash, body }) {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>${esc(title)} · Forum</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
${uiScript()}
<style>
  body{font:15px/1.5 system-ui,sans-serif;max-width:760px;margin:0 auto;padding:0 16px;color:#1d2430}
  header{display:flex;gap:16px;align-items:center;border-bottom:1px solid #dde;padding:10px 0;margin-bottom:16px}
  header .brand{font-weight:700;margin-right:auto;text-decoration:none;color:inherit}
  a{color:#2557a7} .muted{color:#667} .small{font-size:13px}
  .card{border:1px solid #dde;border-radius:8px;padding:12px 14px;margin:10px 0}
  .removed{background:#fafafa;color:#888;font-style:italic}
  .banner{background:#fff4e5;border:1px solid #f0c27b;border-radius:8px;padding:10px 14px;margin:10px 0}
  .flash{background:#e8f4ea;border:1px solid #9cc8a5;border-radius:8px;padding:8px 12px}
  form.inline{display:inline} button.link{background:none;border:none;color:#2557a7;padding:0;cursor:pointer;font:inherit}
  input[type=text],input[type=password],textarea,select{width:100%;box-sizing:border-box;padding:6px;font:inherit}
  textarea{min-height:70px} label{display:block;margin:8px 0 2px}
  .badge{background:#c33;color:#fff;border-radius:10px;padding:0 7px;font-size:12px}
  .actions{font-size:13px;display:flex;gap:12px;margin-top:6px;align-items:baseline}
</style></head>
<body>
<header>
  <a class="brand" href="/">Forum</a>
  ${
    user
      ? `<a href="/notifications" data-testid="nav-notifications">Notifications${me.unread ? ` <span class="badge" data-testid="unread-count">${me.unread}</span>` : ''}</a>
         <a href="/reports">My reports</a>
         <a href="/account">Account</a>
         <a href="/users/${esc(user.username)}">@${esc(user.username)}</a>
         <form class="inline" method="post" action="/logout"><button class="link">Log out</button></form>`
      : `<a href="/login">Log in</a> <a href="/signup">Sign up</a>`
  }
</header>
${user ? suspendedBannerHtml(me, { appealHref: '/account' }) : ''}
${flash ? `<p class="flash" data-testid="flash">${esc(flash)}</p>` : ''}
${body}
</body></html>`;
}

export function authForm({ mode, error }) {
  const signup = mode === 'signup';
  return `<h1>${signup ? 'Sign up' : 'Log in'}</h1>
  ${error ? `<p class="banner">${esc(error)}</p>` : ''}
  <form method="post" action="/${mode}">
    <label>Username <input type="text" name="username" required pattern="[A-Za-z0-9_\\-]{3,32}"></label>
    <label>Password <input type="password" name="password" required minlength="6"></label>
    ${signup ? '<label>Bio <input type="text" name="bio" maxlength="200"></label>' : ''}
    <p><button>${signup ? 'Create account' : 'Log in'}</button></p>
  </form>`;
}

const removedNotice = (ref, owner) => moderationNoticeHtml({ ref, state: 'removed', owner }, { appealHref: '/account' });

function postCard(p, { user, full = false }) {
  if (p.deleted_at) return `<div class="card removed">[deleted by author]</div>`;
  const own = p.author_id === user?.id;
  if (p.removed_at && !own) return `<div class="card removed" data-testid="post-removed">${removedNotice(`post:${p.id}`, false)}</div>`;
  return `<article class="card ${p.removed_at ? 'removed' : ''}" data-testid="post" data-id="${esc(p.id)}">
    ${p.removed_at ? `<div data-testid="post-removed-own">${removedNotice(`post:${p.id}`, true)}</div>` : ''}
    <h2 style="margin:0"><a href="/posts/${esc(p.id)}">${esc(p.title)}</a></h2>
    <div class="muted small">by <a href="/users/${esc(p.username)}">@${esc(p.username)}</a> · ${ago(p.created_at)}${p.edited_at ? ' · edited' : ''}</div>
    ${full ? `<p data-testid="post-body">${esc(p.body)}</p>` : `<p>${esc(p.body.slice(0, 200))}${p.body.length > 200 ? '…' : ''}</p>`}
    ${
      full && user
        ? `<div class="actions">${
            own
              ? `<a href="/posts/${esc(p.id)}/edit">Edit</a>
                 <form class="inline" method="post" action="/posts/${esc(p.id)}/delete"><button class="link">Delete</button></form>`
              : reportButtonHtml(`post:${p.id}`)
          }</div>`
        : ''
    }
  </article>`;
}

export function home({ user, active, posts }) {
  return `${
    user && active
      ? `<form class="card" method="post" action="/posts">
          <label>Title <input type="text" name="title" required maxlength="140"></label>
          <label>What's on your mind? <textarea name="body" required maxlength="5000"></textarea></label>
          <p><button data-testid="submit-post">Post</button></p>
        </form>`
      : ''
  }
  ${posts.map((p) => postCard(p, { user })).join('') || '<p class="muted">No posts yet.</p>'}`;
}

export function postPage({ user, active, post, comments }) {
  return `${postCard(post, { user, full: true })}
  <h3>Comments</h3>
  ${comments
    .map((c) => {
      const own = c.author_id === user?.id;
      if (c.deleted_at) return `<div class="card removed" id="${esc(c.id)}">[deleted]</div>`;
      if (c.removed_at && !own) return `<div class="card removed" id="${esc(c.id)}" data-testid="comment-removed">${removedNotice(`comment:${c.id}`, false)}</div>`;
      return `<div class="card ${c.removed_at ? 'removed' : ''}" id="${esc(c.id)}" data-testid="comment" data-id="${esc(c.id)}">
        ${c.removed_at ? removedNotice(`comment:${c.id}`, true) : ''}
        <div class="muted small"><a href="/users/${esc(c.username)}">@${esc(c.username)}</a> · ${ago(c.created_at)}</div>
        <div data-testid="comment-body">${esc(c.body)}</div>
        ${
          user
            ? `<div class="actions">${
                own
                  ? `<form class="inline" method="post" action="/comments/${esc(c.id)}/delete"><button class="link">Delete</button></form>`
                  : reportButtonHtml(`comment:${c.id}`)
              }</div>`
            : ''
        }
      </div>`;
    })
    .join('')}
  ${
    user && active && !post.removed_at && !post.deleted_at
      ? `<form method="post" action="/posts/${esc(post.id)}/comments">
          <label>Add a comment <textarea name="body" required maxlength="2000"></textarea></label>
          <p><button data-testid="submit-comment">Comment</button></p></form>`
      : ''
  }`;
}

export function editPostForm({ post }) {
  return `<h1>Edit post</h1><form method="post" action="/posts/${esc(post.id)}/edit">
    <label>Title <input type="text" name="title" required value="${esc(post.title)}"></label>
    <label>Body <textarea name="body" required>${esc(post.body)}</textarea></label>
    <p><button>Save</button></p></form>`;
}

export function profile({ user, profileUser, posts }) {
  return `<h1>@${esc(profileUser.username)}</h1>
    ${profileUser.suspended_at ? '<p class="banner" data-testid="profile-suspended">This account is suspended.</p>' : ''}
    <p>${esc(profileUser.bio)}</p>
    <p class="muted small">Joined ${ago(profileUser.created_at)}</p>
    ${user && user.id !== profileUser.id ? `<div>${reportButtonHtml(`user:${profileUser.id}`, { heading: `Report @${profileUser.username}` })}</div>` : ''}
    <h3>Posts</h3>${posts.map((p) => postCard(p, { user })).join('') || '<p class="muted">None.</p>'}`;
}

export const myReports = () => `<h1>My reports</h1>${elementHtml('ts-my-reports')}`;
export const notificationsPage = () => `<h1>Notifications</h1>${elementHtml('ts-notifications', { 'mark-read': true })}`;
export const accountPage = () =>
  `<h1>Account</h1><h3>Moderation decisions about you</h3>${elementHtml('ts-appeal-form', { 'empty-text': 'None. Keep it up!' })}`;
