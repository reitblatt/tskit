import { newId, validSignup } from '@tskit-examples/shared/app';

export default defineEventHandler(async (event) => {
  const form = await readLimitedForm(event);
  const username = formText(form, 'username') ?? '';
  const password = formText(form, 'password') ?? '';
  const bio = formText(form, 'bio') ?? '';
  if (!validSignup(username, password)) throw createError({ statusCode: 400, statusMessage: 'Invalid username or password', data: { retry: '/signup' } });
  if (await prisma.user.findUnique({ where: { username } })) throw createError({ statusCode: 409, statusMessage: 'Username taken', data: { retry: '/signup' } });
  const ts = await useTrustSafety();
  const user = { id: newId('u'), username, passwordHash: hashPassword(password), bio: bio.slice(0, 200) };
  await prisma.$transaction(async (tx) => {
    await tx.user.create({ data: user });
    await syncToCoop(ts, tx, ts.ref('user', user.id));
  });
  await startSession(event, user.id);
  return sendRedirect(event, '/', 302);
});
