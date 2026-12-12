// What the server puts on the router context: the services (server/app.ts), and per request the
// signed-in user and their account state (the root route's middleware).
import type { AccountView } from '@tskit/core';
import { createContext } from 'react-router';

import type { User } from '../database/schema';
import type { Services } from './.server/services';

export const servicesContext = createContext<Services>();

/** The signed-in user, or null. */
export const userContext = createContext<User | null>(null);

/**
 * The signed-in user's account state from tskit (active, suspension, unread notices), read at most
 * once per request: the layout's banner and a page's post form must agree.
 */
export const accountContext = createContext<() => Promise<AccountView | null>>(async () => null);
