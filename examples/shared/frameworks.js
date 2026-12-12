// The ten framework examples and the ports they listen on. Coop calls each example's webhook at
// http://localhost:<port>/tskit/webhook (set by `tskit sync` from its tskit.config.js), so an
// example always runs on its own port: in development and under the E2E suite alike.
// `second` is the web-only second instance of the two-instance E2E test.

export const FRAMEWORKS = {
  express: { port: 4100, second: 4101, title: 'Express' },
  fastify: { port: 4110, second: 4111, title: 'Fastify' },
  nestjs: { port: 4120, second: 4121, title: 'NestJS' },
  adonisjs: { port: 4130, second: 4131, title: 'AdonisJS' },
  nextjs: { port: 4140, second: 4141, title: 'Next.js' },
  hono: { port: 4150, second: 4151, title: 'Hono' },
  sveltekit: { port: 4160, second: 4161, title: 'SvelteKit' },
  nuxt: { port: 4170, second: 4171, title: 'Nuxt' },
  'react-router': { port: 4180, second: 4181, title: 'React Router' },
  koa: { port: 4190, second: 4191, title: 'Koa' },
};

/** The example's entry in FRAMEWORKS; throws on an unknown name. */
export function framework(name) {
  const fw = FRAMEWORKS[name];
  if (!fw) throw new Error(`unknown framework '${name}' (one of ${Object.keys(FRAMEWORKS).join(', ')})`);
  return { name, ...fw };
}

/** Database names: `tskit_<name>` for development, `tskit_<name>_e2e` for the E2E suite. */
export const databaseName = (name, e2e = false) => `tskit_${name.replace(/-/g, '_')}${e2e ? '_e2e' : ''}`;

export const PG_SERVER = process.env.PG_SERVER_URL ?? 'postgres://postgres:postgres123@localhost:5432';

export const databaseUrl = (name, e2e = false) => `${PG_SERVER.replace(/\/$/, '')}/${databaseName(name, e2e)}`;

/**
 * Host HMA's Docker container reaches this machine on (the Docker bridge gateway), for media URLs:
 * HMA can't fetch `localhost`.
 */
export const DOCKER_HOST_IP = process.env.DOCKER_HOST_IP ?? '172.18.0.1';
