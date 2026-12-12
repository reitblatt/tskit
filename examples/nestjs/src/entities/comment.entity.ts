import { Column, Entity, Index, JoinColumn, ManyToOne, PrimaryColumn, type Relation } from 'typeorm';

import { Post } from './post.entity.js';
import { User } from './user.entity.js';

export type CommentStatus = 'published' | 'removed' | 'deleted';

@Entity('comments')
@Index(['postId', 'createdAt'])
export class Comment {
  @PrimaryColumn('text')
  id: string;

  @Column('text')
  postId: string;

  @ManyToOne(() => Post, { nullable: false })
  @JoinColumn({ name: 'postId' })
  post: Relation<Post>;

  @Column('text')
  authorId: string;

  @ManyToOne(() => User, { nullable: false })
  @JoinColumn({ name: 'authorId' })
  author: Relation<User>;

  @Column('text')
  body: string;

  @Column('text')
  status: CommentStatus;

  @Column('timestamptz')
  createdAt: Date;
}
