import { Body, Controller, Get, NotFoundException, Param, Post as HttpPost, Redirect, Req, Res, UploadedFile, UseGuards, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { MAX_IMAGE_BYTES, POST_CREATED, sniffImage } from '@tskit-examples/shared/app';
import { RequireActiveGuard } from '@tskit/nestjs';
import type { Request, Response } from 'express';

import { SignedInGuard } from '../auth/guards.js';
import { CurrentUser } from '../auth/session.js';
import type { Post } from '../entities/post.entity.js';
import type { User } from '../entities/user.entity.js';
import { MediaStore } from '../trust-safety/media-store.service.js';
import { page, PageException, PageRenderer, redirectTo } from '../views/pages.js';
import * as V from '../views/views.js';
import { PostsService } from './posts.service.js';

type PostForm = { title?: string; body?: string };

/** Readers see published posts and placeholders for removed and deleted ones; authors also see their held and blocked posts. */
const visible = (post: Post | null, user?: User): post is Post => Boolean(post) && (post!.authorId === user?.id || !['held', 'blocked'].includes(post!.status));
/** The post page's <title>: placeholders don't show the title either. */
const pageTitle = (post: Post, user?: User) =>
  post.status === 'deleted' ? 'Post deleted' : post.status === 'removed' && post.authorId !== user?.id ? 'Post removed' : post.title;
const editable = (post: Post | null, user: User): post is Post => Boolean(post) && post!.authorId === user.id && post!.status === 'published';

@Controller()
export class PostsController {
  constructor(
    private readonly posts: PostsService,
    private readonly media: MediaStore,
    private readonly renderer: PageRenderer,
  ) {}

  /** Whether the signed-in user may post and comment (the same answer the layout's banner uses). */
  private isActive = async (req: Request) => Boolean((await this.renderer.me(req))?.active);

  @Get()
  async home(@Req() req: Request, @CurrentUser() user?: User) {
    return page('Home', V.home({ user, active: await this.isActive(req), posts: await this.posts.feed() }));
  }

  @HttpPost('posts')
  @Redirect()
  @UseGuards(SignedInGuard, RequireActiveGuard)
  @UseInterceptors(FileInterceptor('image', { limits: { fileSize: MAX_IMAGE_BYTES, files: 1 } }))
  async create(@CurrentUser() user: User, @Body() form: PostForm, @UploadedFile() file?: { buffer: Buffer; size: number }) {
    const title = form.title?.trim();
    const body = form.body?.trim();
    if (!title || !body) return redirectTo('/', 'Title and body are required');
    const bytes = file?.size ? file.buffer : undefined;
    const mime = bytes && sniffImage(bytes);
    if (bytes && !mime) return redirectTo('/', 'Images must be PNG, JPEG, GIF or WebP');
    const post = await this.posts.create(user.id, { title, body, image: bytes && mime ? { bytes, mime } : undefined });
    return redirectTo(`/posts/${post.id}`, POST_CREATED[post.status as keyof typeof POST_CREATED]);
  }

  @Get('posts/:id')
  async show(@Param('id') id: string, @Req() req: Request, @CurrentUser() user?: User) {
    const post = await this.posts.get(id);
    if (!visible(post, user)) throw new PageException(404, 'Not found', V.notAvailable());
    const comments = await this.posts.comments(post.id);
    return page(pageTitle(post, user), V.postPage({ user, active: await this.isActive(req), post, comments }));
  }

  @Get('posts/:id/image')
  async image(@Param('id') id: string, @Res() res: Response, @CurrentUser() user?: User) {
    const post = await this.posts.get(id);
    const canSee = post?.imageFile && (post.status === 'published' || (post.authorId === user?.id && post.status !== 'deleted'));
    if (!canSee) return res.status(404).end();
    res
      .type(post.imageMime!)
      .set('cache-control', 'private, no-store')
      .send(await this.media.read(post.imageFile!));
  }

  @Get('posts/:id/edit')
  @UseGuards(SignedInGuard, RequireActiveGuard)
  async editForm(@Param('id') id: string, @CurrentUser() user: User) {
    const post = await this.posts.get(id);
    if (!editable(post, user)) throw new NotFoundException();
    return page('Edit', V.editPostForm({ post }));
  }

  @HttpPost('posts/:id/edit')
  @Redirect()
  @UseGuards(SignedInGuard, RequireActiveGuard)
  async edit(@Param('id') id: string, @CurrentUser() user: User, @Body() form: PostForm) {
    const post = await this.posts.get(id);
    if (!editable(post, user)) throw new NotFoundException();
    const title = form.title?.trim();
    const body = form.body?.trim();
    if (!title || !body) return redirectTo(`/posts/${post.id}/edit`, 'Title and body are required');
    await this.posts.edit(post.id, { title, body });
    return redirectTo(`/posts/${post.id}`);
  }

  @HttpPost('posts/:id/delete')
  @Redirect()
  @UseGuards(SignedInGuard)
  async delete(@Param('id') id: string, @CurrentUser() user: User) {
    const post = await this.posts.get(id);
    if (!post || post.authorId !== user.id) throw new NotFoundException();
    await this.posts.delete(post);
    return redirectTo('/me', 'Post deleted');
  }

  @HttpPost('posts/:id/comments')
  @Redirect()
  @UseGuards(SignedInGuard, RequireActiveGuard)
  async comment(@Param('id') id: string, @CurrentUser() user: User, @Body('body') text?: string) {
    const post = await this.posts.get(id);
    if (!post || post.status !== 'published') throw new NotFoundException();
    const body = text?.trim();
    if (!body) return redirectTo(`/posts/${post.id}`, 'Comment is empty');
    const commentId = await this.posts.addComment(post.id, user.id, body);
    return redirectTo(`/posts/${post.id}#${commentId}`);
  }

  @HttpPost('comments/:id/delete')
  @Redirect()
  @UseGuards(SignedInGuard)
  async deleteComment(@Param('id') id: string, @CurrentUser() user: User) {
    const comment = await this.posts.getComment(id);
    if (!comment || comment.authorId !== user.id) throw new NotFoundException();
    await this.posts.deleteComment(comment.id);
    return redirectTo(`/posts/${comment.postId}`, 'Comment deleted');
  }
}
