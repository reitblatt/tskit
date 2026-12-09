import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

import { openStorage } from '../src/db.js';

const dir = mkdtempSync(join(tmpdir(), 'tskit-cli-db-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('openStorage on SQLite', () => {
  it('refuses a URL that is not postgres, without creating a file', async () => {
    for (const url of ['pg://user:secret@localhost/app', 'postgress://localhost/app', 'sqlite:app.db']) {
      await expect(openStorage(url, { from: dir, create: true })).rejects.toThrow('not a postgres:// URL or a SQLite file path');
    }
    await expect(openStorage('pg://user:secret@localhost/app', { from: dir })).rejects.not.toThrow('secret');
  });

  it('refuses a missing file unless asked to create it (tskit migrate)', async () => {
    const file = join(dir, 'new', 'app.db');
    await expect(openStorage(file, { from: dir })).rejects.toThrow(`no SQLite database at ${file}`);
    const { storage, close } = await openStorage(file, { from: dir, create: true });
    try {
      expect((await storage.migrate()).length).toBeGreaterThan(0);
      expect(await storage.missingMigrations()).toEqual([]);
    } finally {
      await close();
    }
    expect(existsSync(file)).toBe(true);
  });
});
