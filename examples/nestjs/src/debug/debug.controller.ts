import { Controller, Get, Inject, NotFoundException, Param } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { debugItem } from '@tskit-examples/shared/debug';
import type { DataSource } from 'typeorm';

import { Comment } from '../entities/comment.entity.js';
import { Post } from '../entities/post.entity.js';
import { User } from '../entities/user.entity.js';
import { TRUST_SAFETY, type TrustSafety } from '../trust-safety/trust-safety.provider.js';

/** Introspection for the E2E suite (async Coop round trips). Registered only with ENABLE_DEBUG_ROUTES=1. */
@Controller('_debug')
export class DebugController {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    @Inject(TRUST_SAFETY) private readonly ts: TrustSafety,
  ) {}

  private readonly rows: Record<string, (id: string) => Promise<{ status: string; owner: string; gate?: unknown } | undefined>> = {
    post: async (id) => {
      const p = await this.dataSource.manager.findOneBy(Post, { id });
      return p ? { status: p.status, owner: p.authorId, gate: p.gate } : undefined;
    },
    comment: async (id) => {
      const c = await this.dataSource.manager.findOneBy(Comment, { id });
      return c ? { status: c.status, owner: c.authorId } : undefined;
    },
    user: async (id) => {
      const u = await this.dataSource.manager.findOneBy(User, { id });
      return u ? { status: u.suspendedAt ? 'suspended' : 'active', owner: u.id } : undefined;
    },
  };

  @Get('items/:entity/:id')
  async item(@Param('entity') entity: string, @Param('id') id: string) {
    const row = Object.hasOwn(this.rows, entity) ? await this.rows[entity](id) : undefined;
    if (!row) throw new NotFoundException();
    return debugItem(this.ts, this.ts.ref(entity, id), row);
  }
}
