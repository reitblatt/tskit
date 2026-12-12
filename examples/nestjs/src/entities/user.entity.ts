import { Column, Entity, PrimaryColumn } from 'typeorm';

@Entity('users')
export class User {
  @PrimaryColumn('text')
  id: string;

  @Column('text', { unique: true })
  username: string;

  @Column('text')
  passwordHash: string;

  @Column('text', { default: '' })
  bio: string;

  @Column('timestamptz')
  createdAt: Date;

  /** Set by the `suspend` effect, cleared by `unsuspend`. */
  @Column('timestamptz', { nullable: true })
  suspendedAt: Date | null;
}
