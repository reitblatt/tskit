// Cross-site form posts are refused, as SvelteKit's `csrf.checkOrigin` does: the SameSite=Lax session
// cookie alone doesn't stop another site from posting `/login` with the attacker's credentials.
// Requests without an Origin header (curl, Coop's webhook calls) pass.
export default defineEventHandler((event) => {
  if (['GET', 'HEAD', 'OPTIONS'].includes(event.method)) return;
  const origin = getHeader(event, 'origin');
  if (origin === undefined || origin === new URL(APP_URL).origin || origin === getRequestURL(event).origin) return;
  throw createError({ statusCode: 403, statusMessage: 'Cross-site form posts are not allowed' });
});
