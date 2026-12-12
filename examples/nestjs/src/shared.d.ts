// Types for the shared JavaScript helpers (examples/shared), which ship without declarations.
declare module '@tskit-examples/shared/app' {
  export const newId: (prefix: 'u' | 'p' | 'c') => string;
  export const now: () => string;
  export const extOf: (mime: string) => string;
  export const sniffImage: (bytes: Uint8Array) => string | null;
  export const MAX_IMAGE_BYTES: number;
  export const GATE_STATUS: Record<'allow' | 'hold' | 'block', 'published' | 'held' | 'blocked'>;
  export const POST_CREATED: Record<'published' | 'held' | 'blocked', string>;
  export const validSignup: (username: unknown, password: unknown) => boolean;
  export const requireSecret: (name: string) => string;
}

declare module '@tskit-examples/shared/frameworks' {
  export const framework: (name: string) => { name: string; port: number; second: number; title: string };
  export const databaseUrl: (name: string, e2e?: boolean) => string;
}

declare module '@tskit-examples/shared/debug' {
  import type { AnyTrustSafety, EntityRef } from '@tskit/core';
  export function debugItem(ts: AnyTrustSafety, ref: EntityRef, row: { status: string; owner: string; gate?: unknown }): Promise<unknown>;
}

declare module '@tskit-examples/shared/tskit-config' {
  import type { TrustSafetyConfig } from '@tskit/core';
  export function appConfig(name: string): TrustSafetyConfig;
}
