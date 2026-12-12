// The signed-in user and their account state (suspension, unread notices), read once per page view:
// the layout and the page both render from this one read.
export default defineEventHandler(async (event) => {
  const user = await currentUser(event);
  if (!user) return { user: null, me: null };
  const ts = await useTrustSafety();
  return { user: { id: user.id, username: user.username }, me: await ts.me(ts.ref('user', user.id)) };
});
