export default defineEventHandler(async (event) => {
  const { username = '', password = '' } = await readBody<Record<string, string>>(event);
  const user = await prisma.user.findUnique({ where: { username } });
  if (!user || !checkPassword(password, user.passwordHash)) throw createError({ statusCode: 401, statusMessage: 'Wrong username or password', data: { retry: '/login' } });
  await startSession(event, user.id);
  return sendRedirect(event, '/', 302);
});
