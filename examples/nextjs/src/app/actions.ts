'use server';
// Form submissions. Every new, edited or deleted post, comment and user is queued for Coop
// (syncToCoop) in the same transaction as the write, so Coop's rules see it and moderators see the
// latest version. New posts are a route handler (app/posts/route.ts): multipart with the upload gate.
import { newId, validSignup } from '@tskit-examples/shared/app';
import { revalidatePath } from 'next/cache';
import { forbidden, notFound, redirect } from 'next/navigation';

import { prisma } from '@/lib/db';
import { media } from '@/lib/media';
import { checkPassword, currentUser, endSession, hashPassword, startSession } from '@/lib/session';
import { commentRef, postRef, syncToCoop, tskit, userRef } from '@/lib/tskit';
import { withFlash } from '@/lib/urls';

export type FormState = { error?: string } | undefined;

const field = (form: FormData, name: string) => {
  const v = form.get(name);
  return typeof v === 'string' ? v : '';
};

async function signedIn() {
  const user = await currentUser();
  if (!user) redirect('/login');
  return user;
}

/** Posting, commenting and editing need an active (not suspended) account. */
async function activeUser() {
  const user = await signedIn();
  if (!(await (await tskit()).isActive(userRef(user.id)))) forbidden();
  return user;
}

export async function signup(_prev: FormState, form: FormData): Promise<FormState> {
  const username = field(form, 'username');
  const password = field(form, 'password');
  if (!validSignup(username, password)) return { error: 'Invalid username or password' };
  if (await prisma.user.findUnique({ where: { username }, select: { id: true } })) return { error: 'Username taken' };
  const user = { id: newId('u'), username, passwordHash: hashPassword(password), bio: field(form, 'bio').slice(0, 200) };
  await prisma.$transaction(async (tx) => {
    await tx.user.create({ data: user });
    await syncToCoop(tx, userRef(user.id));
  });
  await startSession(user.id);
  redirect('/');
}

export async function login(_prev: FormState, form: FormData): Promise<FormState> {
  const user = await prisma.user.findUnique({ where: { username: field(form, 'username') } });
  if (!user || !checkPassword(field(form, 'password'), user.passwordHash)) return { error: 'Wrong username or password' };
  await startSession(user.id);
  redirect('/');
}

export async function logout() {
  await endSession();
  redirect('/');
}

// Only published posts can be edited: an author could otherwise swap in worse content after review.
export async function editPost(id: string, form: FormData) {
  const user = await activeUser();
  const title = field(form, 'title').trim();
  const body = field(form, 'body').trim();
  const post = await prisma.post.findUnique({ where: { id } });
  if (!post || post.authorId !== user.id || post.status !== 'published') notFound();
  if (!title || !body) redirect(withFlash(`/posts/${id}/edit`, 'Title and body are required'));
  await prisma.$transaction(async (tx) => {
    await tx.post.updateMany({ where: { id, status: 'published' }, data: { title, body, editedAt: new Date() } });
    await syncToCoop(tx, postRef(id));
  });
  redirect(`/posts/${id}`);
}

export async function deletePost(id: string) {
  const user = await signedIn();
  const post = await prisma.post.findUnique({ where: { id } });
  if (!post || post.authorId !== user.id) notFound();
  if (post.status !== 'deleted') {
    await prisma.$transaction(async (tx) => {
      await tx.post.update({ where: { id }, data: { status: 'deleted', imageFile: null } });
      await syncToCoop(tx, postRef(id));
    });
    if (post.imageFile) media.delete(post.imageFile);
  }
  redirect(withFlash('/me', 'Post deleted'));
}

export async function addComment(postId: string, form: FormData) {
  const user = await activeUser();
  const post = await prisma.post.findUnique({ where: { id: postId }, select: { status: true } });
  if (post?.status !== 'published') notFound();
  const body = field(form, 'body').trim();
  if (!body) redirect(withFlash(`/posts/${postId}`, 'Comment is empty'));
  const id = newId('c');
  await prisma.$transaction(async (tx) => {
    await tx.comment.create({ data: { id, postId, authorId: user.id, body, status: 'published' } });
    await syncToCoop(tx, commentRef(id));
  });
  // Only the hash differs from the page the form is on: the router would scroll without refetching it.
  revalidatePath(`/posts/${postId}`);
  redirect(`/posts/${postId}#${id}`);
}

export async function deleteComment(id: string) {
  const user = await signedIn();
  const c = await prisma.comment.findUnique({ where: { id } });
  if (!c || c.authorId !== user.id) notFound();
  await prisma.$transaction(async (tx) => {
    await tx.comment.updateMany({ where: { id, status: { not: 'deleted' } }, data: { status: 'deleted' } });
    await syncToCoop(tx, commentRef(id));
  });
  redirect(withFlash(`/posts/${c.postId}`, 'Comment deleted'));
}
