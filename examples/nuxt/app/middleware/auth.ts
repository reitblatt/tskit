// Pages for signed-in users.
export default defineNuxtRouteMiddleware(() => {
  if (!useSessionState().value.user) return navigateTo('/login');
});
