import { createRouteHandlers } from '@tskit/next';

import { currentUser } from '@/lib/session';
import { tskit } from '@/lib/tskit';

/** tskit's webhook (raw body), JSON API (as the signed-in user) and Web Components bundle. */
export const { GET, POST, PUT, PATCH, DELETE } = createRouteHandlers(tskit, { getUser: () => currentUser() });
