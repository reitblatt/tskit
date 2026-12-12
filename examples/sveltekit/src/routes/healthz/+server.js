import { json } from '@sveltejs/kit';

// The init hook has finished before the server answers anything.
export const GET = () => json({ ok: true });
