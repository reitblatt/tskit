# @tskit quickstart

Trust & safety for an Express app on [ROOST Coop](https://github.com/roostorg/coop):
users report content, moderators decide in Coop's review console, and the decision
comes back to your app as an effect you write. `examples/forum` is the full version
of what follows.

| Package | What |
| --- | --- |
| `@tskit/core` | `defineConfig`, `createTrustSafety`: submit/report/appeal, webhooks, ledger, outbox, notifications |
| `@tskit/express` | `tskitRouter` (webhook + JSON API + UI bundle), `requireActive` |
| `@tskit/ui` | Web Components (`<ts-report-button>`, `<ts-my-reports>`, `<ts-notifications>`, `<ts-appeal-form>`, …) and SSR helpers |
| `@tskit/media` | HMA upload gate, add-to-bank, signed media URLs |
| `@tskit/cli` | `tskit sync`, `tskit doctor`, `tskit webhooks list/replay` |
| `@tskit/testing` | `Moderator` (decide jobs via GraphQL or Coop's console), image fixtures, browser bootstrap |

## 1. Coop org and config

You need a Coop org, its API key, and an org admin login (Coop's config API needs a
user session). Put them in `.env` next to the config:

```bash
COOP_API_KEY=…
COOP_ADMIN_EMAIL=admin@example.com
COOP_ADMIN_PASSWORD=…
```

`tskit.config.js`:

```js
import { defineConfig } from '@tskit/core';

export default defineConfig({
  coop: { url: 'http://localhost:8080', apiKey: process.env.COOP_API_KEY },
  webhookUrl: 'http://localhost:3001/tskit/webhook',
  entities: {
    user: { kind: 'user', fields: { username: 'string!' }, roles: { displayName: 'username' } },
    post: {
      kind: 'content',
      fields: { title: 'string!', body: 'string!', author: 'ref:user!' },
      roles: { displayName: 'title', creatorId: 'author' },
    },
  },
  policies: { spam: { name: 'Spam', type: 'SPAM' } },
  actions: {
    remove: { name: 'Remove content', on: ['post'], undo: 'restore', state: 'removed' },
  },
  queues: { reports: { name: 'Reports', default: true }, appeals: { name: 'Appeals', appeals: true, default: true } },
  appeals: { enabled: true },
});
```

```bash
pnpm exec tskit sync         # prints the plan
pnpm exec tskit sync --yes   # creates item types, policy, action, queues, callbacks; writes .tskit/state.json
```

Gitignore `.tskit/`: the state file holds per-environment Coop ids.

## 2. Wire the app

```js
import { createTrustSafety, sqliteStorage } from '@tskit/core';
import { tskitRouter } from '@tskit/express';
import { reportButtonHtml, uiScript } from '@tskit/ui';
import config from './tskit.config.js';

const ts = createTrustSafety({
  config,
  storage: sqliteStorage(db), // your node:sqlite DatabaseSync; tskit adds tskit_* tables
  load: {
    user: (id) => db.prepare('SELECT username FROM users WHERE id = ?').get(id),
    post: (id) => db.prepare('SELECT title, body, author_id AS author FROM posts WHERE id = ?').get(id),
  },
  // Only what the reporter can see is reportable (required: hidden items mustn't be probeable).
  canReport: ({ target }) => !db.prepare('SELECT hidden FROM posts WHERE id = ?').get(target.id)?.hidden,
  effects: {
    remove: ({ ref }) => db.prepare('UPDATE posts SET hidden = 1 WHERE id = ?').run(ref.id),
    restore: ({ ref }) => db.prepare('UPDATE posts SET hidden = 0 WHERE id = ?').run(ref.id),
  },
});

// Before any body parser: Coop's webhook needs the raw body.
app.use(tskitRouter(ts, { getUser: (req) => req.user && { id: req.user.id } }));

// Send content to Coop when it is created, edited or deleted. submit() is synchronous: call it
// inside the transaction that writes the post, and it commits or rolls back with it (and throws,
// rolling it back, if the item can't be sent). Keep such transactions free of `await`.
app.post('/posts', (req, res) => {
  tx(db, () => { // BEGIN … COMMIT (ROLLBACK on throw), as in examples/forum/src/db.js
    /* insert the post */
    ts.submit(ts.ref('post', post.id));
  });
  /* … */
});
```

In your pages:

```js
`<head>${uiScript()}</head>
 …
 ${reportButtonHtml(`post:${post.id}`)}
 <ts-notifications mark-read></ts-notifications>
 <ts-appeal-form></ts-appeal-form>`
```

## 3. Report → decision → effect

1. A user clicks **Report**, picks a reason and sends it. The report goes to Coop's
   review queue (through a retried outbox), and shows as "Under review" in `<ts-my-reports>`.
2. A moderator opens the job in Coop's review console and picks **Remove content**.
3. Coop calls `/tskit/webhook`. tskit verifies the signature, drops repeats, runs your
   `remove` effect, records the decision, tells the author (with an appeal link) and
   tells the reporter the outcome.
4. If the author appeals in `<ts-appeal-form>` and the moderator accepts, tskit runs
   `restore`.

Check the setup with `pnpm exec tskit doctor --db <your sqlite file>`. In Playwright tests, decide jobs with
`@tskit/testing`:

```js
import { Moderator } from '@tskit/testing';
const mod = await Moderator.fromConfig('tskit.config.js');
await mod.decide({ entity: 'post', id }, 'remove', { policy: 'spam' });
```

## Develop

```bash
pnpm install && pnpm build   # from the repo root
pnpm test                    # unit tests (vitest)
pnpm lint                    # type-check
```
