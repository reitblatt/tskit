import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

import { openStorage } from '../src/db.js';

const dir = mkdtempSync(join(tmpdir(), 'tskit-cli-db-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('openStorage on SQLite', () => {
  it('refuses a URL that is not postgres, without creating a file, and prints only its scheme', async () => {
    const urls = [
      'pg://user:secret@localhost/app',
      'pg://user:pa/secret@host/db',
      'pg://user:p@secret@host/db',
      'pg://localhost/app?password=secret',
      'pgsql:user:secret@host',
      'postgress://localhost/app',
      'sqlite:app.db',
    ];
    for (const url of urls) {
      const error = await openStorage(url, { from: dir, create: true }).then(
        () => null,
        (e: Error) => e,
      );
      expect(error?.message).toContain('not a postgres:// URL or a SQLite file path');
      expect(error?.message).not.toContain('secret');
      expect(error?.message).toContain(`--db ${url.slice(0, url.indexOf(':'))}:…`);
      expect(existsSync(resolve(url))).toBe(false);
    }
  });

  it('opens a file whose name has a colon when written as a relative path', async () => {
    const { storage, close } = await openStorage(join(dir, 'backup:2024.db'), { from: dir, create: true });
    try {
      expect((await storage.migrate()).length).toBeGreaterThan(0);
    } finally {
      await close();
    }
    await expect(openStorage('backup:2024.db', { from: dir })).rejects.toThrow('write ./backup:…');
    rmSync(join(dir, 'backup:2024.db'));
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
