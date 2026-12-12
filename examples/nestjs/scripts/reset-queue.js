// E2E reset: empties this app's BullMQ queue (under REDIS_PREFIX only; other keys stay).
import { Queue } from 'bullmq';
import { Redis } from 'ioredis';

const prefix = process.env.REDIS_PREFIX ?? 'tskit-nestjs';
const connection = new Redis(process.env.REDIS_URL ?? 'redis://localhost:6379', { maxRetriesPerRequest: null });
const queue = new Queue('tskit-sync', { connection, prefix });
await queue.obliterate({ force: true });
await queue.close();
connection.disconnect();
console.log(`[reset] emptied BullMQ queue ${prefix}:tskit-sync`);
