import { Inject, Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { extOf, GATE_STATUS, newId } from '@tskit-examples/shared/app';
import { type DataSource, Not } from 'typeorm';

import { Comment } from '../entities/comment.entity.js';
import { Post, type PostStatus } from '../entities/post.entity.js';
import { CoopSync } from '../trust-safety/coop-sync.service.js';
import { MediaStore } from '../trust-safety/media-store.service.js';
import { TRUST_SAFETY, type TrustSafety } from '../trust-safety/trust-safety.provider.js';

/**
 * Posts and comments. Every new, edited or deleted post and comment is queued for Coop
 * (`sync.queue(ref, { tx })`) in the write's transaction, so Coop's rules see it and moderators see
 * the latest version.
 */
@Injectable()
export class PostsService {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    @Inject(TRUST_SAFETY) private readonly ts: TrustSafety,
    private readonly sync: CoopSync,
    private readonly media: MediaStore,
  ) {}

  private readonly postRef = (id: string) => this.ts.ref('post', id);

  feed() {
    return this.dataSource.manager.find(Post, { where: { status: 'published' }, relations: { author: true }, order: { createdAt: 'DESC' }, take: 50 });
  }

  publishedBy(authorId: string) {
    return this.dataSource.manager.find(Post, { where: { authorId, status: 'published' }, relations: { author: true }, order: { createdAt: 'DESC' } });
  }

  /** Every post of the author's but deleted ones, for "My posts". */
  ownPosts(authorId: string) {
    return this.dataSource.manager.find(Post, { where: { authorId, status: Not('deleted') }, order: { createdAt: 'DESC' } });
  }

  get(id: string) {
    return this.dataSource.manager.findOne(Post, { where: { id }, relations: { author: true } });
  }

  comments(postId: string) {
    return this.dataSource.manager.find(Comment, { where: { postId }, relations: { author: true }, order: { createdAt: 'ASC' } });
  }

  getComment(id: string) {
    return this.dataSource.manager.findOneBy(Comment, { id });
  }

  /** A new post. With an image it goes through the upload gate first; returns its status. */
  async create(authorId: string, { title, body, image }: { title: string; body: string; image?: { bytes: Buffer; mime: string } }): Promise<{ id: string; status: PostStatus }> {
    const post = { id: newId('p'), authorId, title, body, createdAt: new Date() };
    if (!image) {
      await this.dataSource.transaction(async (tx) => {
        await tx.insert(Post, { ...post, status: 'published' });
        await this.sync.queue(this.postRef(post.id), { tx });
      });
      return { id: post.id, status: 'published' };
    }
    const file = `${post.id}.${extOf(image.mime)}`;
    await this.media.write(file, image.bytes);
    // Unpublished until the upload gate has looked at it; the gate needs the post to load.
    await this.dataSource.manager.insert(Post, { ...post, imageFile: file, imageMime: image.mime, status: 'held' });
    // Outside a transaction: the HMA lookup can take seconds. A hold or block is recorded (and the
    // author notified) by the library.
    const gate = await this.ts.media.check({ bytes: image.bytes, ref: this.postRef(post.id), filename: file });
    const status = GATE_STATUS[gate.verdict];
    // Blocked posts go to Coop too: its rules add the strike and keep the record.
    await this.dataSource.transaction(async (tx) => {
      await tx.update(Post, post.id, { status, gate: { ...gate, matches: undefined } });
      await this.sync.queue(this.postRef(post.id), { tx });
    });
    return { id: post.id, status };
  }

  /** Only published posts can be edited: an author could otherwise swap in worse content after review. */
  edit(id: string, { title, body }: { title: string; body: string }) {
    return this.dataSource.transaction(async (tx) => {
      await tx.update(Post, { id, status: 'published' }, { title, body, editedAt: new Date() });
      await this.sync.queue(this.postRef(id), { tx });
    });
  }

  async delete(post: Post) {
    if (post.status === 'deleted') return;
    await this.dataSource.transaction(async (tx) => {
      await tx.update(Post, post.id, { status: 'deleted', imageFile: null });
      await this.sync.queue(this.postRef(post.id), { tx });
    });
    if (post.imageFile) await this.media.delete(post.imageFile);
  }

  async addComment(postId: string, authorId: string, body: string) {
    const id = newId('c');
    await this.dataSource.transaction(async (tx) => {
      await tx.insert(Comment, { id, postId, authorId, body, status: 'published', createdAt: new Date() });
      await this.sync.queue(this.ts.ref('comment', id), { tx });
    });
    return id;
  }

  deleteComment(id: string) {
    return this.dataSource.transaction(async (tx) => {
      await tx.update(Comment, { id, status: Not('deleted') }, { status: 'deleted' });
      await this.sync.queue(this.ts.ref('comment', id), { tx });
    });
  }
}
