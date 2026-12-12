// One read of the user's account state per page: the layout's banner and badge and the page's
// forms all render from it, so a suspension can't land between two reads and show both.
export default defineNuxtRouteMiddleware(async () => {
  const nuxtApp = useNuxtApp();
  if (import.meta.client && nuxtApp.isHydrating && nuxtApp.payload.serverRendered) return;
  useSessionState().value = await useRequestFetch()<Session>('/api/session');
});
