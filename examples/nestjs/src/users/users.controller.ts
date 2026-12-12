import { Controller, Get, Inject, Param, UseGuards } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import type { DataSource } from 'typeorm';

import { SignedInGuard } from '../auth/guards.js';
import { CurrentUser } from '../auth/session.js';
import { User } from '../entities/user.entity.js';
import { PostsService } from '../posts/posts.service.js';
import { TRUST_SAFETY, type TrustSafety } from '../trust-safety/trust-safety.provider.js';
import { page, PageException } from '../views/pages.js';
import * as V from '../views/views.js';

@Controller()
export class UsersController {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    @Inject(TRUST_SAFETY) private readonly ts: TrustSafety,
    private readonly posts: PostsService,
  ) {}

  @Get('users/:username')
  async profile(@Param('username') username: string, @CurrentUser() user?: User) {
    const profileUser = await this.dataSource.manager.findOneBy(User, { username });
    if (!profileUser) throw new PageException(404, 'Not found', '<p>No such user.</p>');
    return page(`@${profileUser.username}`, V.profile({ user, profileUser, posts: await this.posts.publishedBy(profileUser.id) }));
  }

  @Get('me')
  @UseGuards(SignedInGuard)
  async myPosts(@CurrentUser() user: User) {
    const posts = await this.posts.ownPosts(user.id);
    // The decision on each post its author can appeal, or has appealed.
    const decisions = new Map();
    for (const p of posts) decisions.set(p.id, (await this.ts.status(this.ts.ref('post', p.id))).enforcements.find((e) => e.canAppeal || e.appeal));
    return page('My posts', V.myPosts({ posts, decisions }));
  }

  // Reports, notifications and appeals are @tskit/ui elements talking to /tskit/api.
  @Get('reports')
  @UseGuards(SignedInGuard)
  reports() {
    return page('My reports', V.myReports());
  }

  @Get('notifications')
  @UseGuards(SignedInGuard)
  notifications() {
    return page('Notifications', V.notificationsPage());
  }

  @Get('account')
  @UseGuards(SignedInGuard)
  account() {
    return page('Account', V.accountPage());
  }
}
