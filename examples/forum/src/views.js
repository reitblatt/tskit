// Server-rendered HTML. Deliberately plain.

export const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

const ago = (iso) => new Date(iso).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' });

export function layout({ title, user, unread = 0, flash, body }) {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>${esc(title)} · Forum</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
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
  .actions{font-size:13px;display:flex;gap:12px;margin-top:6px}
</style></head>
<body>
<header>
  <a class="brand" href="/">Forum</a>
  ${
    user
      ? `<a href="/notifications" data-testid="nav-notifications">Notifications${unread ? ` <span class="badge" data-testid="unread-count">${unread}</span>` : ''}</a>
         <a href="/reports">My reports</a>
         <a href="/account">Account</a>
         <a href="/users/${esc(user.username)}">@${esc(user.username)}</a>
         <form class="inline" method="post" action="/logout"><button class="link">Log out</button></form>`
      : `<a href="/login">Log in</a> <a href="/signup">Sign up</a>`
  }
</header>
${user?.suspended_at ? `<div class="banner" data-testid="suspended-banner">Your account is suspended (${esc(user.suspension_reason)}). You can read but not post, comment or report. <a href="/account">Appeal</a></div>` : ''}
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

const reportLink = (kind, id) => `<a href="/report/${kind}/${esc(id)}" data-testid="report-${kind}">Report</a>`;

function postCard(p, { user, full = false }) {
  if (p.deleted_at) return `<div class="card removed">[deleted by author]</div>`;
  if (p.removed_at && p.author_id !== user?.id) {
    return `<div class="card removed" data-testid="post-removed">[removed by moderators]</div>`;
  }
  return `<article class="card ${p.removed_at ? 'removed' : ''}" data-testid="post" data-id="${esc(p.id)}">
    ${p.removed_at ? '<p class="small" data-testid="post-removed-own">Removed by moderators: only you can see this. <a href="/account">Appeal</a></p>' : ''}
    <h2 style="margin:0"><a href="/posts/${esc(p.id)}">${esc(p.title)}</a></h2>
    <div class="muted small">by <a href="/users/${esc(p.username)}">@${esc(p.username)}</a> · ${ago(p.created_at)}${p.edited_at ? ' · edited' : ''}</div>
    ${full ? `<p data-testid="post-body">${esc(p.body)}</p>` : `<p>${esc(p.body.slice(0, 200))}${p.body.length > 200 ? '…' : ''}</p>`}
    ${
      full && user
        ? `<div class="actions">${
            p.author_id === user.id
              ? `<a href="/posts/${esc(p.id)}/edit">Edit</a>
                 <form class="inline" method="post" action="/posts/${esc(p.id)}/delete"><button class="link">Delete</button></form>`
              : reportLink('post', p.id)
          }</div>`
        : ''
    }
  </article>`;
}

export function home({ user, posts }) {
  return `${
    user && !user.suspended_at
      ? `<form class="card" method="post" action="/posts">
          <label>Title <input type="text" name="title" required maxlength="140"></label>
          <label>What's on your mind? <textarea name="body" required maxlength="5000"></textarea></label>
          <p><button data-testid="submit-post">Post</button></p>
        </form>`
      : ''
  }
  ${posts.map((p) => postCard(p, { user })).join('') || '<p class="muted">No posts yet.</p>'}`;
}

export function postPage({ user, post, comments }) {
  return `${postCard(post, { user, full: true })}
  <h3>Comments</h3>
  ${comments
    .map((c) => {
      if (c.deleted_at) return `<div class="card removed" id="${esc(c.id)}">[deleted]</div>`;
      if (c.removed_at && c.author_id !== user?.id)
        return `<div class="card removed" id="${esc(c.id)}" data-testid="comment-removed">[removed by moderators]</div>`;
      return `<div class="card ${c.removed_at ? 'removed' : ''}" id="${esc(c.id)}" data-testid="comment" data-id="${esc(c.id)}">
        ${c.removed_at ? '<p class="small">Removed by moderators: only you can see this.</p>' : ''}
        <div class="muted small"><a href="/users/${esc(c.username)}">@${esc(c.username)}</a> · ${ago(c.created_at)}</div>
        <div data-testid="comment-body">${esc(c.body)}</div>
        ${
          user
            ? `<div class="actions">${
                c.author_id === user.id
                  ? `<form class="inline" method="post" action="/comments/${esc(c.id)}/delete"><button class="link">Delete</button></form>`
                  : reportLink('comment', c.id)
              }</div>`
            : ''
        }
      </div>`;
    })
    .join('')}
  ${
    user && !user.suspended_at && !post.removed_at && !post.deleted_at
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
    ${user && user.id !== profileUser.id ? `<p>${reportLink('user', profileUser.id)}</p>` : ''}
    <h3>Posts</h3>${posts.map((p) => postCard(p, { user })).join('') || '<p class="muted">None.</p>'}`;
}

export function reportForm({ kind, target, policies, error }) {
  return `<h1>Report ${kind === 'user' ? `@${esc(target.username)}` : `this ${kind}`}</h1>
    <blockquote class="card">${esc(kind === 'user' ? target.bio : kind === 'post' ? target.title : target.body)}</blockquote>
    ${error ? `<p class="banner">${esc(error)}</p>` : ''}
    <form method="post" action="/report/${kind}/${esc(target.id)}">
      <label>Reason
        <select name="policy" data-testid="report-reason" required>
          ${policies.map((p) => `<option value="${esc(p.key)}">${esc(p.name)}</option>`).join('')}
        </select></label>
      <label>Details (optional) <textarea name="reason" maxlength="1000" data-testid="report-details"></textarea></label>
      <p><button data-testid="submit-report">Send report</button></p>
    </form>`;
}

const reportStatus = (r) =>
  r.status === 'resolved'
    ? r.resolution === 'actioned'
      ? 'Action taken'
      : 'No violation found'
    : r.status === 'failed'
      ? 'Could not be submitted'
      : 'Under review';

export function myReports({ reports }) {
  return `<h1>My reports</h1>
    ${
      reports
        .map(
          (r) => `<div class="card" data-testid="my-report" data-target="${esc(r.target_id)}">
          ${esc(r.target_kind)} <code>${esc(r.target_id)}</code> · ${esc(r.policy_name)} ·
          <strong data-testid="report-status">${reportStatus(r)}</strong>
          <div class="muted small">${ago(r.created_at)}</div></div>`,
        )
        .join('') || '<p class="muted">You have not reported anything.</p>'
    }`;
}

export function notificationsPage({ notifications }) {
  return `<h1>Notifications</h1>
    ${
      notifications
        .map(
          (n) => `<div class="card" data-testid="notification" data-kind="${esc(n.kind)}">
          ${n.read_at ? '' : '<strong>New</strong> · '}${esc(n.message)}
          ${n.link ? ` <a href="${esc(n.link)}">View</a>` : ''}
          <div class="muted small">${ago(n.created_at)}</div></div>`,
        )
        .join('') || '<p class="muted">Nothing yet.</p>'
    }`;
}

const effectLabel = { 'remove-content': 'Content removed', 'suspend-user': 'Account suspended', 'warn-user': 'Warning' };

export function accountPage({ actions }) {
  return `<h1>Account</h1><h3>Moderation decisions about you</h3>
    ${
      actions
        .map(
          (a) => `<div class="card" data-testid="moderation-action" data-effect="${esc(a.effect)}">
          <strong>${effectLabel[a.effect] ?? esc(a.effect)}</strong> · ${esc(a.target_kind)} <code>${esc(a.target_id)}</code>
          · ${esc(JSON.parse(a.policies_json).map((p) => p.name).join(', '))}
          ${a.decision_reason ? `<div class="small">Moderator note: ${esc(a.decision_reason)}</div>` : ''}
          <div class="small">${
            a.reversed_at
              ? '<span data-testid="action-reversed">Reversed on appeal</span>'
              : a.appeal_status
                ? `Appeal: <span data-testid="appeal-status">${esc(a.appeal_status)}</span>`
                : a.effect === 'warn-user'
                  ? ''
                  : `<a href="/appeals/new?action=${esc(a.id)}" data-testid="appeal-link">Appeal this decision</a>`
          }</div></div>`,
        )
        .join('') || '<p class="muted">None. Keep it up!</p>'
    }`;
}

export function appealForm({ action, targetLabel, error }) {
  return `<h1>Appeal</h1>
    <p>Decision: <strong>${effectLabel[action.effect]}</strong> on ${esc(targetLabel)}
    for ${esc(JSON.parse(action.policies_json).map((p) => p.name).join(', '))}.</p>
    ${error ? `<p class="banner">${esc(error)}</p>` : ''}
    <form method="post" action="/appeals">
      <input type="hidden" name="action" value="${esc(action.id)}">
      <label>Why should we reconsider? <textarea name="reason" required maxlength="2000" data-testid="appeal-reason"></textarea></label>
      <p><button data-testid="submit-appeal">Submit appeal</button></p>
    </form>`;
}
