import { requireActive } from '@tskit/sveltekit';

export async function POST({ locals }) {
  await requireActive(globalThis.tskitTest, locals.user);
  return new Response(null, { status: 201 });
}
