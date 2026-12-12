import { Column, Entity, Index, JoinColumn, ManyToOne, PrimaryColumn, type Relation } from 'typeorm';

import { User } from './user.entity.js';

/** `held` and `blocked` posts are visible to their author only; `deleted` means deleted by its author. */
export type PostStatus = 'published' | 'held' | 'blocked' | 'removed' | 'deleted';

@Entity('posts')
@Index(['status', 'createdAt'])
export class Post {
  @PrimaryColumn('text')
  id: string;

  @Column('text')
  authorId: string;

  @ManyToOne(() => User, { nullable: false })
  @JoinColumn({ name: 'authorId' })
  author: Relation<User>;

  @Column('text')
  title: string;

  @Column('text')
  body: string;

  /** Under DATA_DIR/media; null without an image or once the post is deleted. */
  @Column('text', { nullable: true })
  imageFile: string | null;

  @Column('text', { nullable: true })
  imageMime: string | null;

  @Column('text')
  status: PostStatus;

  /** The upload gate's result, without its matches. */
  @Column('jsonb', { nullable: true })
  gate: Record<string, unknown> | null;

  @Column('timestamptz')
  createdAt: Date;

  @Column('timestamptz', { nullable: true })
  editedAt: Date | null;
}
