import type { MigrationInterface, QueryRunner } from 'typeorm';

/** The app's tables, as TypeORM generates them from the entities. tskit's come from `ts.storage.migrate()`. */
export class AppTables1797071838861 implements MigrationInterface {
  async up(q: QueryRunner) {
    await q.query(
      `CREATE TABLE "users" ("id" text NOT NULL, "username" text NOT NULL, "passwordHash" text NOT NULL, "bio" text NOT NULL DEFAULT '', "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL, "suspendedAt" TIMESTAMP WITH TIME ZONE, CONSTRAINT "UQ_fe0bb3f6520ee0469504521e710" UNIQUE ("username"), CONSTRAINT "PK_a3ffb1c0c8416b9fc6f907b7433" PRIMARY KEY ("id"))`,
    );
    await q.query(
      `CREATE TABLE "posts" ("id" text NOT NULL, "authorId" text NOT NULL, "title" text NOT NULL, "body" text NOT NULL, "imageFile" text, "imageMime" text, "status" text NOT NULL, "gate" jsonb, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL, "editedAt" TIMESTAMP WITH TIME ZONE, CONSTRAINT "PK_2829ac61eff60fcec60d7274b9e" PRIMARY KEY ("id"))`,
    );
    await q.query(`CREATE INDEX "IDX_88a7b458a43b57e29e37e26f1b" ON "posts" ("status", "createdAt")`);
    await q.query(
      `CREATE TABLE "comments" ("id" text NOT NULL, "postId" text NOT NULL, "authorId" text NOT NULL, "body" text NOT NULL, "status" text NOT NULL, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL, CONSTRAINT "PK_8bf68bc960f2b69e818bdb90dcb" PRIMARY KEY ("id"))`,
    );
    await q.query(`CREATE INDEX "IDX_a4367f08021b501ba78f98ae01" ON "comments" ("postId", "createdAt")`);
    await q.query(`ALTER TABLE "posts" ADD CONSTRAINT "FK_c5a322ad12a7bf95460c958e80e" FOREIGN KEY ("authorId") REFERENCES "users"("id")`);
    await q.query(`ALTER TABLE "comments" ADD CONSTRAINT "FK_e44ddaaa6d058cb4092f83ad61f" FOREIGN KEY ("postId") REFERENCES "posts"("id")`);
    await q.query(`ALTER TABLE "comments" ADD CONSTRAINT "FK_4548cc4a409b8651ec75f70e280" FOREIGN KEY ("authorId") REFERENCES "users"("id")`);
  }

  async down(q: QueryRunner) {
    await q.query(`DROP TABLE "comments"`);
    await q.query(`DROP TABLE "posts"`);
    await q.query(`DROP TABLE "users"`);
  }
}
