import { requireActive } from '@tskit/sveltekit';

export const load = async ({ locals }) => ({ user: (await requireActive(globalThis.tskitTest, locals.user)).id });

export const actions = {
  default: async ({ locals }) => ({ done: (await requireActive(globalThis.tskitTest, locals.user)).id }),
};
