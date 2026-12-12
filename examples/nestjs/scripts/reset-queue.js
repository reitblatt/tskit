// E2E reset: empties this app's BullMQ queue (under REDIS_PREFIX only; other keys stay).
import { Queue } from 'bullmq';

const prefix = process.env.REDIS_PREFIX ?? 'tskit-nestjs';
const queue = new Queue('tskit-sync', { connection: { url: process.env.REDIS_URL ?? 'redis://localhost:6379' }, prefix });
await queue.obliterate({ force: true });
await queue.close();
console.log(`[reset] emptied BullMQ queue ${prefix}:tskit-sync`);
