// HTML builders shared by the custom elements and the SSR helpers, so server-rendered and
// client-rendered markup are identical. Everything interpolated is escaped.

export const esc = (s: unknown): string =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

const time = (iso: string) =>
  `<time class="ts-time" datetime="${esc(iso)}">${esc(new Date(iso).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' }))}</time>`;

export interface MeView {
  user: { id: string } | null;
  active: boolean;
  suspension: { policies: string[]; enforcementId: string } | null;
  unread: number;
}

export interface ReportItem {
  id: string;
  target: string;
  entity: string;
  policyLabel: string;
  status: string;
  statusLabel: string;
  createdAt: string;
}

export interface NotificationItem {
  id: string;
  kind: string;
  message: string;
  link: string | null;
  /** The item the notification is about, e.g. `photo:p_1`. */
  ref?: string | null;
  createdAt: string;
  readAt: string | null;
}

export interface EnforcementItem {
  id: string;
  ref: string;
  entity: string;
  effect: string;
  label: string;
  policies: string[];
  reason: string | null;
  reversedAt: string | null;
  appeal: { id: string; status: string } | null;
  canAppeal: boolean;
  createdAt: string;
}

export interface StatusItem {
  ref: string;
  state: string;
  owner?: boolean;
}

export const STATE_LABELS: Record<string, string> = {
  published: 'Published',
  held: 'Under review',
  blocked: 'Blocked: matches a known prohibited image',
  removed: 'Removed by moderators',
  suspended: 'Suspended',
};

export function suspendedBanner(me: Pick<MeView, 'active' | 'suspension'> | null, opts: { appealHref?: string | null } = {}): string {
  if (!me || me.active) return '';
  const why = me.suspension?.policies.length ? ` (${esc(me.suspension.policies.join(', '))})` : '';
  const appeal = opts.appealHref ? ` <a href="${esc(opts.appealHref)}">Appeal</a>` : '';
  return `<div class="ts-banner" role="status">Your account is suspended${why}. You can read but not post, comment or report.${appeal}</div>`;
}

/** Placeholder for moderated content: the owner learns why and how to appeal; others see a stub. */
export function moderationNotice(status: StatusItem | null, opts: { appealHref?: string | null } = {}): string {
  if (!status || !['removed', 'held', 'blocked'].includes(status.state)) return '';
  const label = STATE_LABELS[status.state] ?? status.state;
  if (!status.owner) return `<p class="ts-notice" data-state="${esc(status.state)}">[${esc(label.toLowerCase())}]</p>`;
  const appeal = opts.appealHref && status.state === 'removed' ? ` <a href="${esc(opts.appealHref)}">Appeal</a>` : '';
  return `<p class="ts-notice" data-state="${esc(status.state)}">${esc(label)}: only you can see this.${appeal}</p>`;
}

export function uploadStatus(status: StatusItem | null): string {
  if (!status) return '';
  const label = status.state === 'held' ? `${STATE_LABELS.held} (only visible to you)` : (STATE_LABELS[status.state] ?? status.state);
  return `<span class="ts-upload-status" data-state="${esc(status.state)}">${esc(label)}</span>`;
}

// Phrasing content only, so the button can sit inside a paragraph.
export function reportButton(opts: { label?: string } = {}): string {
  return `<button type="button" class="ts-button ts-report-trigger" aria-haspopup="dialog">${esc(opts.label ?? 'Report')}</button> <span class="ts-status" role="status"></span>`;
}

export function reportDialog(opts: { heading: string; policies: { key: string; label: string }[] }): string {
  return `<dialog class="ts-dialog" aria-label="${esc(opts.heading)}">
  <form class="ts-form" novalidate>
    <h2 class="ts-heading">${esc(opts.heading)}</h2>
    <label class="ts-field">Reason
      <select name="policy" required>
        ${opts.policies.map((p) => `<option value="${esc(p.key)}">${esc(p.label)}</option>`).join('')}
      </select>
    </label>
    <label class="ts-field">Details (optional)
      <textarea name="details" maxlength="1000"></textarea>
    </label>
    <p class="ts-error" role="alert" hidden></p>
    <div class="ts-actions">
      <button type="submit" class="ts-button ts-primary">Send report</button>
      <button type="button" class="ts-button" data-cancel>Cancel</button>
    </div>
  </form>
</dialog>`;
}

export function reportList(reports: ReportItem[], opts: { emptyText?: string } = {}): string {
  if (!reports.length) return `<p class="ts-empty">${esc(opts.emptyText ?? 'You have not reported anything.')}</p>`;
  return `<ul class="ts-list">${reports
    .map(
      (r) => `<li class="ts-item" data-target="${esc(r.target)}" data-status="${esc(r.status)}">
    <span class="ts-entity">${esc(r.entity)}</span> · <span class="ts-policy">${esc(r.policyLabel)}</span> ·
    <strong class="ts-report-status">${esc(r.statusLabel)}</strong> ${time(r.createdAt)}
  </li>`,
    )
    .join('')}</ul>`;
}

export function notificationList(items: NotificationItem[], opts: { emptyText?: string } = {}): string {
  if (!items.length) return `<p class="ts-empty">${esc(opts.emptyText ?? 'Nothing yet.')}</p>`;
  return `<ul class="ts-list">${items
    .map(
      (n) => `<li class="ts-item" data-kind="${esc(n.kind)}"${n.ref ? ` data-ref="${esc(n.ref)}"` : ''}${n.readAt ? '' : ' data-unread'}>
    ${n.readAt ? '' : '<strong class="ts-new">New</strong> · '}<span class="ts-message">${esc(n.message)}</span>${
      n.link ? ` <a href="${esc(n.link)}">View</a>` : ''
    } ${time(n.createdAt)}
  </li>`,
    )
    .join('')}</ul>`;
}

export function enforcementList(items: EnforcementItem[], opts: { emptyText?: string } = {}): string {
  if (!items.length) return `<p class="ts-empty">${esc(opts.emptyText ?? 'No moderation decisions about you.')}</p>`;
  return `<ul class="ts-list">${items
    .map((e) => {
      const status = e.reversedAt
        ? '<span class="ts-appeal-status" data-status="reversed">Reversed on appeal</span>'
        : e.appeal
          ? `Appeal: <span class="ts-appeal-status" data-status="${esc(e.appeal.status)}">${esc(e.appeal.status)}</span>`
          : e.canAppeal
            ? `<button type="button" class="ts-button" data-appeal="${esc(e.id)}" aria-expanded="false">Appeal this decision</button>`
            : '';
      return `<li class="ts-item" data-effect="${esc(e.effect)}" data-enforcement="${esc(e.id)}" data-target="${esc(e.ref)}">
    <strong>${esc(e.label)}</strong> · ${esc(e.entity)}${e.policies.length ? ` · ${esc(e.policies.join(', '))}` : ''} ${time(e.createdAt)}
    ${e.reason ? `<div class="ts-note">Moderator note: ${esc(e.reason)}</div>` : ''}
    <div class="ts-item-status">${status}</div>
  </li>`;
    })
    .join('')}</ul>`;
}

export function appealForm(enforcementId: string): string {
  return `<form class="ts-form ts-appeal" data-for="${esc(enforcementId)}">
    <label class="ts-field">Why should we reconsider?
      <textarea name="reason" required maxlength="2000"></textarea>
    </label>
    <p class="ts-error" role="alert" hidden></p>
    <div class="ts-actions"><button type="submit" class="ts-button ts-primary">Submit appeal</button></div>
  </form>`;
}
