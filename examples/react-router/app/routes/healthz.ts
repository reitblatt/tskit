// The server listens only once the database, migrations and tskit are ready (server/app.ts).
export const loader = () => Response.json({ ok: true });
