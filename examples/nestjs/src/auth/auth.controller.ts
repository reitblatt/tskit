import { Body, Controller, Get, Post, Redirect, Res } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { newId, validSignup } from '@tskit-examples/shared/app';
import type { Response } from 'express';
import type { DataSource } from 'typeorm';

import { User } from '../entities/user.entity.js';
import { CoopSync } from '../trust-safety/coop-sync.service.js';
import { page, PageException } from '../views/pages.js';
import * as V from '../views/views.js';
import { checkPassword, endSession, hashPassword, startSession } from './session.js';

type Credentials = { username?: string; password?: string; bio?: string };

@Controller()
export class AuthController {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly sync: CoopSync,
  ) {}

  @Get('signup')
  signupForm() {
    return page('Sign up', V.authForm({ mode: 'signup' }));
  }

  @Post('signup')
  @Redirect('/')
  async signup(@Body() { username, password, bio = '' }: Credentials, @Res({ passthrough: true }) res: Response) {
    if (!validSignup(username, password)) throw new PageException(400, 'Sign up', V.authForm({ mode: 'signup', error: 'Invalid username or password' }));
    if (await this.dataSource.manager.existsBy(User, { username })) throw new PageException(409, 'Sign up', V.authForm({ mode: 'signup', error: 'Username taken' }));
    const user = { id: newId('u'), username: username!, passwordHash: hashPassword(password!), bio: bio.slice(0, 200), createdAt: new Date() };
    await this.dataSource.transaction(async (tx) => {
      await tx.insert(User, user);
      await this.sync.queue({ entity: 'user', id: user.id }, { tx });
    });
    startSession(res, user.id);
  }

  @Get('login')
  loginForm() {
    return page('Log in', V.authForm({ mode: 'login' }));
  }

  @Post('login')
  @Redirect('/')
  async login(@Body() { username = '', password = '' }: Credentials, @Res({ passthrough: true }) res: Response) {
    const user = await this.dataSource.manager.findOneBy(User, { username });
    if (!user || !checkPassword(password, user.passwordHash)) throw new PageException(401, 'Log in', V.authForm({ mode: 'login', error: 'Wrong username or password' }));
    startSession(res, user.id);
  }

  @Post('logout')
  @Redirect('/')
  logout(@Res({ passthrough: true }) res: Response) {
    endSession(res);
  }
}
