import { elementHtml, reportButtonHtml, uiScript, uploadStatus } from '@tskit/ui';

const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

export function layout({ title, user, me, body, flash }) {
  return `<!doctype html><html><head><meta charset="utf-8"><title>${esc(title)} · Snapshare</title>
${uiScript()}
<style>
body{font-family:system-ui,sans-serif;max-width:960px;margin:0 auto;padding:0 1rem;color:#222}
nav{display:flex;gap:1rem;align-items:center;padding:.8rem 0;border-bottom:1px solid #ddd;margin-bottom:1rem}
nav .sp{flex:1} a{color:#1a5fb4}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(200px,1fr));gap:1rem}
.card{border:1px solid #ddd;border-radius:8px;padding:.5rem}
.card img{width:100%;border-radius:4px;display:block}
.ts-upload-status{font-size:.85rem;padding:.15rem .4rem;border-radius:4px;background:#eee;display:inline-block;margin:.3rem 0}
.ts-upload-status[data-state=published]{background:#d7f5dd}.ts-upload-status[data-state=held]{background:#fff2c6}
.ts-upload-status[data-state=blocked],.ts-upload-status[data-state=removed]{background:#fbd3d3}
.flash{background:#eef;padding:.6rem;border-radius:6px}
form.inline{display:inline} textarea,input[type=text],input[type=password]{width:100%;box-sizing:border-box;margin:.2rem 0 .6rem}
.muted{color:#777;font-size:.85rem}
</style></head><body>
<nav><strong><a href="/">Snapshare</a></strong><span class="sp"></span>
${user
  ? `<a href="/upload">Upload</a><a href="/me" data-testid="nav-me">My photos</a>
     <a href="/notifications" data-testid="nav-notifications">Notifications${me.unread ? ` (${me.unread})` : ''}</a>
     <span data-testid="whoami">@${esc(user.username)}${me.active ? '' : ' <b data-testid="suspended-badge">(suspended)</b>'}</span>
     <form class="inline" method="post" action="/logout"><button>Log out</button></form>`
  : `<a href="/login">Log in</a><a href="/signup">Sign up</a>`}
</nav>
${flash ? `<p class="flash" data-testid="flash">${esc(flash)}</p>` : ''}
${body}</body></html>`;
}

export function feed(photos) {
  if (!photos.length) return '<p>No photos yet.</p>';
  return `<div class="grid">${photos.map((p) => `
    <div class="card" data-testid="feed-photo" data-photo-id="${p.id}">
      <a href="/p/${p.id}"><img src="/p/${p.id}/image" alt=""></a>
      <div>${esc(p.caption)}</div><div class="muted">@${esc(p.username)}</div>
    </div>`).join('')}</div>`;
}

export function photoPage(p, { user, canSee }) {
  if (!canSee) return '<p data-testid="not-available">This photo is not available.</p>';
  const own = user && user.id === p.owner_id;
  return `<div class="card" style="max-width:520px" data-testid="photo" data-photo-id="${p.id}" data-status="${p.status}">
    <img src="/p/${p.id}/image" alt="">
    <p>${esc(p.caption)}</p><p class="muted">@${esc(p.username)}</p>
    ${own ? uploadStatus({ ref: `photo:${p.id}`, state: p.status }) : ''}
    ${user && !own && p.status === 'published' ? reportButtonHtml(`photo:${p.id}`, { heading: 'Report this photo' }) : ''}
  </div>`;
}

/** `decisions`: photo id → the moderation decision its owner can appeal (or has appealed). */
export function myPhotos(photos, decisions) {
  if (!photos.length) return '<p>You have not uploaded anything yet.</p>';
  return `<div class="grid">${photos.map((p) => {
    const decision = decisions.get(p.id);
    return `<div class="card" data-testid="my-photo" data-photo-id="${p.id}" data-status="${p.status}">
      ${p.file ? `<img src="/p/${p.id}/image" alt="">` : ''}
      <div>${esc(p.caption)}</div>
      ${uploadStatus({ ref: `photo:${p.id}`, state: p.status })}
      ${decision ? elementHtml('ts-appeal-form', { enforcement: decision.id }) : ''}
      <form method="post" action="/p/${p.id}/delete"><button data-testid="delete">Delete</button></form>
    </div>`;
  }).join('')}</div>`;
}

export const notifications = () => elementHtml('ts-notifications', { 'mark-read': true, 'empty-text': 'No notifications.' });

export const uploadSuspended = () => '<p data-testid="upload-suspended">Your account is suspended; you cannot upload.</p>';

export const uploadForm = () => `<form method="post" action="/upload" enctype="multipart/form-data" data-testid="upload-form">
  <label>Image<input type="file" name="image" accept="image/png,image/jpeg,image/gif,image/webp" required></label>
  <label>Caption<textarea name="caption" rows="2"></textarea></label>
  <button data-testid="upload-submit">Upload</button></form>`;

export const authForm = (kind) => `<form method="post" action="/${kind}" data-testid="${kind}-form">
  <label>Username<input type="text" name="username" required></label>
  <label>Password<input type="password" name="password" required></label>
  <button>${kind === 'signup' ? 'Sign up' : 'Log in'}</button></form>`;
