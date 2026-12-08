import type { TrustSafetyConfig, TrustSafetyState } from '@tskit/core';
import type { HmaClient } from '@tskit/media';

export interface SeedOptions {
  config: TrustSafetyConfig;
  state: TrustSafetyState;
  hma: Pick<HmaClient, 'lookup' | 'addContent'>;
  apply: boolean;
  waitIndex: boolean;
  log?: (line: string) => void;
  sleep?: (ms: number) => Promise<void>;
  waitTimeoutMs?: number;
}

/**
 * Adds each bank's `seed` images to HMA once, tracked in `state.seeded`. A seed that HMA
 * already matches in its bank (added by an earlier setup, or with a lost state file) is
 * adopted instead of added again. Seeds added too recently to be indexed can't be seen,
 * so they would be added twice; harmless for matching.
 */
export async function seedBanks(opts: SeedOptions): Promise<void> {
  const { config, state, hma, apply } = opts;
  const log = opts.log ?? console.log;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const banks = Object.entries(config.banks ?? {}).filter(([, b]) => b.seed?.length);
  if (!banks.length) return;
  state.seeded ??= {};
  const seeds: { hmaName: string; bytes: Uint8Array }[] = [];
  for (const [key, bank] of banks) {
    const hmaName = state.banks[key]?.hmaName;
    if (!hmaName) throw new Error(`bank '${key}' has seeds but is not in Coop yet`);
    for (const seed of bank.seed!) {
      const bytes = await seed.bytes();
      seeds.push({ hmaName, bytes });
      const seedKey = `${hmaName}:${seed.id}`;
      if (state.seeded[seedKey]) continue;
      const found = await hma.lookup(bytes, [hmaName]);
      const existing = found.matches.find((m) => m.bank === hmaName);
      if (existing) {
        if (apply) state.seeded[seedKey] = existing.bank_content_id ?? true;
        log(`= seed ${seed.id} already in ${bank.name}${apply ? ': adopted' : ''}`);
        continue;
      }
      if (!apply) {
        log(`+ seed bank ${bank.name} with ${seed.id}`);
        continue;
      }
      const res = await hma.addContent(hmaName, bytes, { content_id: `seed:${seed.id}` });
      state.seeded[seedKey] = res.id ?? true;
      log(`  seeded ${bank.name} with ${seed.id}`);
    }
  }
  if (apply && opts.waitIndex) {
    // HMA matches new bank content only after its periodic index rebuild (R10).
    const deadline = Date.now() + (opts.waitTimeoutMs ?? 6 * 60_000);
    for (const s of seeds) {
      while (!(await hma.lookup(s.bytes, [s.hmaName])).matchedBanks.length) {
        if (Date.now() > deadline) throw new Error(`HMA index never picked up a seed in ${s.hmaName}`);
        log(`  waiting for HMA's index to include ${s.hmaName}...`);
        await sleep(10_000);
      }
    }
    log("  HMA's index includes every seed");
  }
}
