// Browser entry: registers the custom elements. Light DOM, so app CSS and tests reach the markup.
import {
  appealForm,
  enforcementList,
  type EnforcementItem,
  type MeView,
  moderationNotice,
  notificationList,
  type NotificationItem,
  reportButton,
  reportDialog,
  type ReportItem,
  reportList,
  type StatusItem,
  suspendedBanner,
  uploadStatus,
} from './markup.js';
import { ensureStyles } from './styles.js';

class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

function apiBase(el: Element): string {
  return (
    el.getAttribute('api') ??
    document.querySelector('meta[name="tskit-base"]')?.getAttribute('content') ??
    '/tskit'
  ).replace(/\/$/, '');
}

/** The API refuses any request but GET without `Content-Type: application/json`, body or not. */
async function api<T>(el: Element, path: string, init?: { method?: string; body?: unknown }): Promise<T> {
  const method = init?.method ?? 'GET';
  const res = await fetch(`${apiBase(el)}/api${path}`, {
    method,
    credentials: 'same-origin',
    headers: method === 'GET' ? { accept: 'application/json' } : { accept: 'application/json', 'content-type': 'application/json' },
    body: init?.body === undefined ? undefined : JSON.stringify(init.body),
  });
  const json = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new ApiError(json.error ?? `Request failed (${res.status})`, res.status);
  return json;
}

let configPromise: Promise<{ policies: { key: string; label: string }[] }> | null = null;
const loadConfig = (el: Element) => (configPromise ??= api(el, '/config'));

abstract class TsElement extends HTMLElement {
  connectedCallback(): void {
    ensureStyles();
    this.refresh().catch((e) => this.fail(e));
  }

  abstract refresh(): Promise<void>;

  protected fail(e: unknown): void {
    // Not signed in, or the API is unavailable: render nothing rather than an error wall.
    if ((e as ApiError).status === 401) this.hidden = true;
    else console.error(`[tskit] <${this.localName}>`, e);
  }

  protected show(html: string): void {
    this.innerHTML = html;
    this.hidden = !html;
  }
}

/** `<ts-report-button target="post:p_1" label="Report" heading="Report this post">` */
class ReportButton extends HTMLElement {
  connectedCallback(): void {
    ensureStyles();
    if (!this.querySelector('.ts-report-trigger')) this.innerHTML = reportButton({ label: this.getAttribute('label') ?? undefined });
    this.querySelector<HTMLButtonElement>('.ts-report-trigger')!.onclick = () => this.open().catch((e) => this.status(String(e.message)));
  }

  private status(text: string): void {
    this.querySelector('.ts-status')!.textContent = text;
  }

  async open(): Promise<void> {
    const target = this.getAttribute('target') ?? '';
    const entity = target.split(':')[0] || 'item';
    const { policies } = await loadConfig(this);
    this.querySelector('dialog')?.remove();
    this.insertAdjacentHTML('beforeend', reportDialog({ heading: this.getAttribute('heading') ?? `Report this ${entity}`, policies }));
    const dialog = this.querySelector('dialog')!;
    const form = dialog.querySelector('form')!;
    const error = dialog.querySelector<HTMLElement>('.ts-error')!;
    const close = () => {
      dialog.close();
      dialog.remove();
      this.querySelector<HTMLButtonElement>('.ts-report-trigger')!.focus();
    };
    dialog.querySelector<HTMLButtonElement>('[data-cancel]')!.onclick = close;
    dialog.addEventListener('cancel', (e) => {
      e.preventDefault();
      close();
    });
    form.onsubmit = async (e) => {
      e.preventDefault();
      const data = new FormData(form);
      const submit = form.querySelector<HTMLButtonElement>('button[type=submit]')!;
      submit.disabled = true;
      try {
        await api(this, '/reports', { method: 'POST', body: { target, policy: data.get('policy'), details: data.get('details') } });
        close();
        this.status('Thanks. Your report was sent to our moderators.');
        this.dispatchEvent(new CustomEvent('ts-report', { bubbles: true, detail: { target } }));
      } catch (err) {
        if ((err as ApiError).status === 409) {
          close();
          this.status((err as Error).message);
        } else {
          error.textContent = (err as Error).message;
          error.hidden = false;
          submit.disabled = false;
        }
      }
    };
    dialog.showModal();
    dialog.querySelector('select')!.focus();
  }
}

/** `<ts-suspended-banner appeal-href="/account">`: visible only while the user is suspended. */
class SuspendedBanner extends TsElement {
  async refresh(): Promise<void> {
    const me = await api<MeView>(this, '/me');
    this.show(suspendedBanner(me, { appealHref: this.getAttribute('appeal-href') }));
  }
}

/** Moderation state of `target`, or null when this user may not see it (signed out, not the owner, not allowed by `canView`). */
async function statusOf(el: Element): Promise<StatusItem | null> {
  try {
    return await api<StatusItem>(el, `/status/${encodeURIComponent(el.getAttribute('target') ?? '')}`);
  } catch (e) {
    if (e instanceof ApiError && (e.status === 401 || e.status === 404)) return null;
    throw e;
  }
}

/** `<ts-moderation-notice target="post:p_1" appeal-href="/account">` */
class ModerationNotice extends TsElement {
  async refresh(): Promise<void> {
    this.show(moderationNotice(await statusOf(this), { appealHref: this.getAttribute('appeal-href') }));
  }
}

/** `<ts-upload-status target="photo:p_1">` */
class UploadStatus extends TsElement {
  async refresh(): Promise<void> {
    const status = await statusOf(this);
    if (status) this.dataset.state = status.state;
    this.show(uploadStatus(status));
  }
}

/** `<ts-my-reports>`: the signed-in user's reports and their outcomes. */
class MyReports extends TsElement {
  async refresh(): Promise<void> {
    const { reports } = await api<{ reports: ReportItem[] }>(this, '/me/reports');
    this.show(reportList(reports, { emptyText: this.getAttribute('empty-text') ?? undefined }));
  }
}

/**
 * `<ts-notifications mark-read>`: the user's inbox; `mark-read` marks it read once shown. Renders
 * nothing when the app delivers notices its own way (`notify` isn't the inbox: the route is 404).
 */
class Notifications extends TsElement {
  async refresh(): Promise<void> {
    let notifications: NotificationItem[];
    try {
      ({ notifications } = await api<{ notifications: NotificationItem[] }>(this, '/me/notifications'));
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) {
        this.replaceChildren();
        this.hidden = true;
        return;
      }
      throw e;
    }
    this.show(notificationList(notifications, { emptyText: this.getAttribute('empty-text') ?? undefined }));
    if (this.hasAttribute('mark-read') && notifications.some((n) => !n.readAt)) {
      await api(this, '/me/notifications/read', { method: 'POST', body: {} });
      this.dispatchEvent(new CustomEvent('ts-notifications-read', { bubbles: true }));
    }
  }
}

/**
 * `<ts-appeal-form>` lists the decisions about the signed-in user with an appeal form for
 * each appealable one; `enforcement="…"` narrows it to one decision.
 */
class AppealForm extends TsElement {
  async refresh(): Promise<void> {
    const only = this.getAttribute('enforcement');
    const { enforcements } = await api<{ enforcements: EnforcementItem[] }>(this, '/me/enforcements');
    const list = only ? enforcements.filter((e) => e.id === only) : enforcements;
    this.show(enforcementList(list, { emptyText: this.getAttribute('empty-text') ?? undefined }) + '<p class="ts-status" role="status"></p>');
    for (const button of this.querySelectorAll<HTMLButtonElement>('button[data-appeal]')) {
      button.onclick = () => this.openForm(button);
    }
    if (only && list[0]?.canAppeal) this.openForm(this.querySelector<HTMLButtonElement>('button[data-appeal]')!);
  }

  private openForm(button: HTMLButtonElement): void {
    const id = button.dataset.appeal!;
    if (this.querySelector(`form[data-for="${CSS.escape(id)}"]`)) return;
    button.setAttribute('aria-expanded', 'true');
    button.insertAdjacentHTML('afterend', appealForm(id));
    const form = this.querySelector<HTMLFormElement>(`form[data-for="${CSS.escape(id)}"]`)!;
    form.querySelector('textarea')!.focus();
    form.onsubmit = async (e) => {
      e.preventDefault();
      const error = form.querySelector<HTMLElement>('.ts-error')!;
      const reason = String(new FormData(form).get('reason') ?? '').trim();
      if (!reason) {
        error.textContent = 'Please explain your appeal';
        error.hidden = false;
        return;
      }
      try {
        await api(this, '/appeals', { method: 'POST', body: { enforcement: id, reason } });
        await this.refresh();
        this.querySelector('.ts-status')!.textContent = 'Your appeal was submitted. We will notify you of the outcome.';
        this.dispatchEvent(new CustomEvent('ts-appeal', { bubbles: true, detail: { enforcement: id } }));
      } catch (err) {
        error.textContent = (err as Error).message;
        error.hidden = false;
      }
    };
  }
}

const elements: Record<string, CustomElementConstructor> = {
  'ts-report-button': ReportButton,
  'ts-suspended-banner': SuspendedBanner,
  'ts-moderation-notice': ModerationNotice,
  'ts-upload-status': UploadStatus,
  'ts-my-reports': MyReports,
  'ts-notifications': Notifications,
  'ts-appeal-form': AppealForm,
};
for (const [name, ctor] of Object.entries(elements)) {
  if (!customElements.get(name)) customElements.define(name, ctor);
}
