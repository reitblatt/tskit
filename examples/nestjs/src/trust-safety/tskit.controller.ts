import { All, Controller, Get, Inject, Logger, Param, Post, Query, Req, Res } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import type { Request, Response } from 'express';
import type { DataSource } from 'typeorm';

import { Post as PostEntity } from '../entities/post.entity.js';
import { MediaStore } from './media-store.service.js';
import { TRUST_SAFETY, type TrustSafety } from './trust-safety.token.js';

/**
 * tskit's HTTP surface. The body parsers are per route (TrustSafetyModule.configure): the webhook
 * gets the raw bytes its signature covers, the API JSON up to 64 kB. The UI bundle under
 * /tskit/ui is static (main.ts).
 */
@Controller()
export class TskitController {
  private readonly logger = new Logger('tskit');

  constructor(
    @Inject(TRUST_SAFETY) private readonly ts: TrustSafety,
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly media: MediaStore,
  ) {}

  /** Every Coop callback: decisions, appeal outcomes, Ignore. */
  @Post('tskit/webhook')
  async webhook(@Req() req: Request, @Res() res: Response) {
    const rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    const result = await this.ts.handleWebhook({ rawBody, signature: req.get('coop-signature'), deliveryId: req.get('coop-delivery-id') });
    res.status(result.status).json(result.body);
  }

  /** The JSON API the @tskit/ui elements call: reports, appeals, notifications, status. */
  @All('tskit/api/*path')
  async api(@Req() req: Request, @Res() res: Response) {
    try {
      const result = await this.ts.http.handle({
        method: req.method,
        path: req.path.slice('/tskit/api'.length),
        query: req.query,
        body: req.body,
        user: req.user ? { id: req.user.id } : null,
        contentType: req.get('content-type'),
      });
      res.status(result.status).json(result.body);
    } catch (e) {
      this.logger.error(e);
      res.status(500).json({ error: 'Something went wrong' });
    }
  }

  /** Signed URLs for Coop, HMA and moderators: they bypass visibility rules until they expire. */
  @Get('media/:file')
  async mediaFile(@Param('file') file: string, @Query() query: { exp?: string; sig?: string }, @Res() res: Response) {
    const id = this.media.signer.verifyRequest(file, query);
    if (!id) return res.status(403).end();
    const post = await this.dataSource.manager.findOneBy(PostEntity, { id });
    if (!post?.imageFile) return res.status(404).end();
    res
      .type(post.imageMime!)
      .set('cache-control', 'private, no-store')
      .send(await this.media.read(post.imageFile));
  }
}
