import { Controller, Get, Param, Query, Res } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import type { Response } from 'express';
import type { DataSource } from 'typeorm';

import { Post } from '../entities/post.entity.js';
import { MediaStore } from './media-store.service.js';

/** Post images at signed URLs, for Coop, HMA and moderators. */
@Controller()
export class MediaController {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly media: MediaStore,
  ) {}

  /** Signed URLs for Coop, HMA and moderators: they bypass visibility rules until they expire. */
  @Get('media/:file')
  async mediaFile(@Param('file') file: string, @Query() query: { exp?: string; sig?: string }, @Res() res: Response) {
    const id = this.media.signer.verifyRequest(file, query);
    if (!id) return res.status(403).end();
    const post = await this.dataSource.manager.findOneBy(Post, { id });
    if (!post?.imageFile) return res.status(404).end();
    res
      .type(post.imageMime!)
      .set('cache-control', 'private, no-store')
      .send(await this.media.read(post.imageFile));
  }
}
