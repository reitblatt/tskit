import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { serveUi } from '@tskit/ui/serve';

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

  it('every relative import of the bundle is served', async () => {
    const body = await get('/tskit/ui/elements.js')!.text();
    const deps = [...body.matchAll(/from '\.\/([\w.-]+)'/g)].map((m) => m[1]!);
    expect(deps.length).toBeGreaterThan(0);
    for (const dep of deps) expect(get(`/tskit/ui/${dep}`)!.status, dep).toBe(200);
  });

  it('resolves to null outside {basePath}/ui/', () => {
    for (const path of ['/', '/tskit/ui', '/tskit/uix/elements.js', '/tskit/api/me', '/elements.js', '/other/tskit/ui/elements.js']) {
      expect(get(path), path).toBeNull();
    }
    expect(serveUi('/mod/ui/elements.js')).toBeNull();
    expect(serveUi('/mod/ui/elements.js', { basePath: '/mod/' })!.status).toBe(200);
    expect(serveUi('/tskit/ui/elements.js?v=1')!.status).toBe(200);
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
