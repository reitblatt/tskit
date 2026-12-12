import type { MeView } from '@tskit/ui';

export interface Session {
  user: { id: string; username: string } | null;
  /** `ts.me()`: suspension and unread notices. */
  me: MeView | null;
}

/** The signed-in user and their account state, loaded once per navigation (middleware/session.global.ts). */
export const useSessionState = () => useState<Session>('session', () => ({ user: null, me: null }));
