import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import ts from 'typescript';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { normalizeBasePath as coreNormalizeBasePath } from '@tskit/core';
import { createUiServer, serveUi } from '@tskit/ui/serve';

import { collectBundle, writeBundle } from '../scripts/embed-bundle.js';
import { normalizeBasePath } from '../src/base-path.js';

// vitest.setup.ts builds dist before any test runs.
const dist = new URL('../dist/', import.meta.url);
const get = (path: string, init?: RequestInit) => serveUi(new Request(`http://app.test${path}`, init));

describe('serveUi', () => {
  it('serves elements.js and the modules it imports, as built', async () => {
    for (const name of ['elements.js', 'markup.js', 'styles.js']) {
      const res = get(`/tskit/ui/${name}`)!;
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toBe('text/javascript; charset=utf-8');
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
      const built = readFileSync(new URL(name, dist), 'utf8').replace(/\n\/\/# sourceMappingURL=\S+\s*$/, '\n');
      expect(await res.text()).toBe(built);
    }
  });

  it('serves the whole import graph of elements.js, and nothing more', async () => {
    const served = new Set<string>();
    const visit = async (name: string) => {
      if (served.has(name)) return;
      const res = get(`/tskit/ui/${name}`)!;
      expect(res.status, name).toBe(200);
      served.add(name);
      // TypeScript's own scanner: static imports, re-exports and import(), in any quote style.
      for (const { fileName } of ts.preProcessFile(await res.text(), true, true).importedFiles) {
        expect(fileName, `${name} imports ${fileName}`).toMatch(/^\.\.?\//);
        const url = new URL(fileName, `http://app.test/tskit/ui/${name}`);
        expect(url.pathname.startsWith('/tskit/ui/'), `${name} imports ${fileName}`).toBe(true);
        await visit(url.pathname.slice('/tskit/ui/'.length));
      }
    };
    await visit('elements.js');
    expect(served.size).toBeGreaterThan(1);
    const { default: files } = (await import(/* @vite-ignore */ new URL('bundle.js', dist).href)) as { default: Record<string, unknown> };
    expect(Object.keys(files).sort()).toEqual([...served].sort());
  });

  it('resolves to null outside {basePath}/ui/', () => {
    for (const path of ['/', '/tskit/ui', '/tskit/uix/elements.js', '/tskit/api/me', '/elements.js', '/other/tskit/ui/elements.js']) {
      expect(get(path), path).toBeNull();
    }
    expect(serveUi('/mod/ui/elements.js')).toBeNull();
    expect(serveUi('/mod/ui/elements.js', { basePath: '/mod/' })!.status).toBe(200);
    expect(serveUi('/tskit/ui/elements.js?v=1')!.status).toBe(200);
  });

  it('normalizes basePath and rejects one no path can match', () => {
    for (const basePath of ['mod', '/mod', 'mod/', '//mod//']) expect(serveUi('/mod/ui/elements.js', { basePath })?.status, basePath).toBe(200);
    expect(serveUi('/ui/elements.js', { basePath: '/' })!.status).toBe(200);
    expect(serveUi('/my%20app/ui/elements.js', { basePath: '/my app' })!.status).toBe(200);
    for (const basePath of ['/a?b', '/a#b', '/a/../b', '/a/./b', '/%2e%2e/b', '/a\\b']) expect(() => serveUi('/a/ui/elements.js', { basePath }), basePath).toThrow(/basePath/);
  });

  it('keeps each basePath apart when called with several', () => {
    for (let i = 0; i < 2; i++) {
      expect(serveUi('/a/ui/elements.js', { basePath: '/a' })!.status).toBe(200);
      expect(serveUi('/a/ui/elements.js', { basePath: '/b' })).toBeNull();
      expect(serveUi('/b/ui/elements.js', { basePath: '/b' })!.status).toBe(200);
      expect(serveUi('/a/ui/elements.js')).toBeNull();
    }
  });

  it('reads a string as a pathname only, never as a URL with a host', () => {
    for (const path of ['//evil.test/tskit/ui/elements.js', '\\\\evil.test/tskit/ui/elements.js', '/\\evil.test/tskit/ui/elements.js', 'http://evil.test/tskit/ui/elements.js']) {
      expect(serveUi(path), path).toBeNull();
    }
    expect(serveUi('tskit/ui/elements.js')!.status).toBe(200);
  });

  it('serves only the bundle: other dist files, encoded traversal and prototype keys are 404', () => {
    const paths = [
      '/tskit/ui/index.js',
      '/tskit/ui/serve.js',
      '/tskit/ui/bundle.js',
      '/tskit/ui/elements.js.map',
      '/tskit/ui/elements.d.ts',
      '/tskit/ui/..%2fpackage.json',
      '/tskit/ui/..%5cpackage.json',
      '/tskit/ui/%2e%2e%2f%2e%2e%2fpackage.json',
      '/tskit/ui/sub/elements.js',
      '/tskit/ui/elements.js/',
      '/tskit/ui/__proto__',
      '/tskit/ui/constructor',
      '/tskit/ui/hasOwnProperty',
      '/tskit/ui/',
    ];
    for (const path of paths) {
      expect(serveUi(path)?.status, path).toBe(404);
      expect(get(path)?.status, path).toBe(404);
    }
  });

  it('dot segments are resolved before matching: what leaves {basePath}/ui/ is the app\'s', () => {
    for (const path of ['/tskit/ui/../api/me', '/tskit/ui/%2e%2e/package.json', '/tskit/ui/x/../../../etc/passwd']) {
      expect(serveUi(path), path).toBeNull();
      expect(get(path), path).toBeNull();
    }
    expect(serveUi('/tskit/ui/x/../elements.js')!.status).toBe(200);
  });

  it('compares If-None-Match weakly: W/ prefixes, lists and *', () => {
    const etag = get('/tskit/ui/elements.js')!.headers.get('etag')!;
    const status = (inm: string) => get('/tskit/ui/elements.js', { headers: { 'if-none-match': inm } })!.status;
    for (const inm of [etag, `W/${etag}`, `"a",W/${etag}`, `"a" , ${etag} ,"b"`, '*', ' * ']) expect(status(inm), inm).toBe(304);
    for (const inm of ['"a"', `W/"x${etag.slice(1)}`, etag.slice(1, -1), `"a", "b"`, '"*"']) expect(status(inm), inm).toBe(200);
  });

  it('answers HEAD without a body, 304 on a matching ETag, 405 for other methods', async () => {
    const head = get('/tskit/ui/elements.js', { method: 'HEAD' })!;
    expect(head.status).toBe(200);
    expect(await head.text()).toBe('');
    const etag = get('/tskit/ui/elements.js')!.headers.get('etag')!;
    expect(etag).toMatch(/^"[\w-]+"$/);
    expect(get('/tskit/ui/elements.js', { headers: { 'if-none-match': `"other", ${etag}` } })!.status).toBe(304);
    expect(get('/tskit/ui/elements.js', { headers: { 'if-none-match': '"other"' } })!.status).toBe(200);
    const post = get('/tskit/ui/elements.js', { method: 'POST' })!;
    expect(post.status).toBe(405);
    expect(post.headers.get('allow')).toBe('GET, HEAD');
  });
});

describe('createUiServer', () => {
  it('normalizes basePath once and throws at creation for one no path can match', () => {
    const server = createUiServer({ basePath: 'mod/' });
    expect(server('/mod/ui/elements.js')!.status).toBe(200);
    expect(server(new Request('http://app.test/mod/ui/markup.js'))!.status).toBe(200);
    expect(server('/tskit/ui/elements.js')).toBeNull();
    expect(createUiServer()('/tskit/ui/elements.js')!.status).toBe(200);
    for (const basePath of ['/a?b', '/a#b', '/a/../b', '/a/./b', '/%2e%2e/b', '/a\\b']) expect(() => createUiServer({ basePath }), basePath).toThrow(/basePath/);
  });

  it("normalizes basePath exactly as @tskit/core's normalizeBasePath does", () => {
    const outcome = (f: (b?: string) => string, b?: string) => {
      try {
        return f(b);
      } catch (e) {
        return `throws ${(e as Error).message}`;
      }
    };
    const inputs = [undefined, '', '/', '//', 'mod', '/mod', 'mod/', '//mod//', '/a/b/', '/my app/ü', '/a%2Fb', '/a:b/(c)/d*', '/a?b', '/a#b', '/a/../b', '/a/./b', '/%2e%2e/b', '/.', '/a\\b', '/a//b', ' /a '];
    for (const b of inputs) expect(outcome(normalizeBasePath, b), String(b)).toBe(outcome(coreNormalizeBasePath, b));
    expect(normalizeBasePath.toString()).toBe(coreNormalizeBasePath.toString());
  });
});

describe('serveUi without the embedded bundle', () => {
  afterEach(() => {
    vi.doUnmock(new URL('bundle.js', dist).pathname);
    vi.resetModules();
  });

  it('says so when tsc ran but embed-bundle.js did not', async () => {
    vi.resetModules();
    vi.doMock(new URL('bundle.js', dist).pathname, () => ({ default: null }));
    const { serveUi: unbundled } = await import('@tskit/ui/serve');
    expect(() => unbundled('/tskit/ui/elements.js')).toThrow(/built without its bundle/);
    expect(unbundled('/other')).toBeNull();
  });
});

describe('embed-bundle.js', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  const fixture = (files: Record<string, string>) => {
    const dir = mkdtempSync(join(tmpdir(), 'tskit-embed-'));
    dirs.push(dir);
    for (const [name, body] of Object.entries(files)) {
      mkdirSync(join(dir, name, '..'), { recursive: true });
      writeFileSync(join(dir, name), body);
    }
    return pathToFileURL(`${dir}/`);
  };

  it('follows every relative static, re-export and dynamic import, any quotes, into subdirectories', () => {
    const root = fixture({
      'elements.js': [
        "import { a } from './a.js';",
        'import "./side.js";',
        "export * from './re.js';",
        'export { b } from "./b.js";',
        'const lazy = () => import(`./sub/lazy.js`);',
        "const other = () => import ( './sub/other.js' );",
        "// import './commented.js' is a comment, and '/* import(\"./str.js\") */' a string",
        "const s = \"import('./str.js')\";",
        '//# sourceMappingURL=elements.js.map',
      ].join('\n'),
      'a.js': "export const a = 1;\nimport './elements.js';",
      'side.js': '',
      're.js': '',
      'b.js': 'export const b = 2;',
      'sub/lazy.js': "import { a } from '../a.js';\nimport './deeper/x.js';",
      'sub/deeper/x.js': '',
      'sub/other.js': '',
      'unused.js': '',
    });
    const files = collectBundle(root);
    expect(Object.keys(files).sort()).toEqual(['a.js', 'b.js', 'elements.js', 're.js', 'side.js', 'sub/deeper/x.js', 'sub/lazy.js', 'sub/other.js']);
    expect(files['elements.js'].body).not.toContain('sourceMappingURL');
  });

  it('writes bundle.js whole, through a temporary file it leaves nowhere', async () => {
    const root = fixture({ 'elements.js': "import './a.js';", 'a.js': '', 'bundle.js': 'old' });
    writeBundle(root);
    expect(readdirSync(root).sort()).toEqual(['a.js', 'bundle.js', 'elements.js']);
    const { default: files } = (await import(/* @vite-ignore */ new URL('bundle.js', root).href)) as { default: Record<string, unknown> };
    expect(Object.keys(files).sort()).toEqual(['a.js', 'elements.js']);
  });

  it('replaces bundle.js by a rename rather than writing into the old file', () => {
    const root = fixture({ 'elements.js': '', 'old.js': 'old' });
    // Writing in place would follow the link into old.js; a rename replaces the link itself.
    symlinkSync('old.js', new URL('bundle.js', root));
    writeBundle(root);
    expect(lstatSync(new URL('bundle.js', root)).isFile()).toBe(true);
    expect(readFileSync(new URL('old.js', root), 'utf8')).toBe('old');
  });

  it('keeps the old bundle.js, and no temporary file, when writing fails', () => {
    const root = fixture({ 'elements.js': "import 'lit';", 'bundle.js': 'old' });
    expect(() => writeBundle(root)).toThrow(/may import only relative modules/);
    expect(readdirSync(root).sort()).toEqual(['bundle.js', 'elements.js']);
    expect(readFileSync(new URL('bundle.js', root), 'utf8')).toBe('old');
    // The rename fails: bundle.js is a directory.
    const blocked = fixture({ 'elements.js': '', 'bundle.js/x': '' });
    expect(() => writeBundle(blocked)).toThrow();
    expect(readdirSync(blocked).sort()).toEqual(['bundle.js', 'elements.js']);
  });

  it('refuses imports the browser could not load from the bundle', () => {
    for (const [source, message] of [
      ["import 'lit';", /may import only relative modules/],
      ["import 'node:fs';", /may import only relative modules/],
      ["import '../outside.js';", /outside the bundle/],
      ['const m = (n) => import(`./${n}.js`);', /computed specifier/],
      ["const m = (n) => import(n);", /computed specifier/],
    ] as const) {
      expect(() => collectBundle(fixture({ 'elements.js': source })), source).toThrow(message);
    }
  });
});

describe('@tskit/ui/html', () => {
  it('imports no Node APIs, so browser bundles can include it', () => {
    const seen = new Set<string>();
    const visit = (name: string) => {
      if (seen.has(name)) return;
      seen.add(name);
      const source = readFileSync(new URL(name, dist), 'utf8');
      for (const [, spec] of source.matchAll(/(?:\bfrom|\bimport)\s*['"]([^'"]+)['"]/g)) {
        expect(spec, `${name} imports ${spec}`).toMatch(/^\.\//);
        visit(spec!.slice(2));
      }
    };
    visit('html.js');
    expect([...seen].sort()).toEqual(['html.js', 'markup.js', 'styles.js']);
  });
});
