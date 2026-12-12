import { defineConfig } from 'drizzle-kit';

// `pnpm db:generate` only diffs the schema against ./drizzle; the app applies the migrations at startup.
export default defineConfig({
  out: './drizzle',
  schema: './database/schema.ts',
  dialect: 'postgresql',
});
