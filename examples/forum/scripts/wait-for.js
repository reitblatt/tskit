// Waits until a URL answers (the second E2E process starts after the first has reset the database).
const url = process.argv[2];
const deadline = Date.now() + 30_000;
for (;;) {
  try {
    if ((await fetch(url)).status < 500) break;
  } catch {
    // Not listening yet.
  }
  if (Date.now() > deadline) {
    console.error(`${url} did not answer within 30 s`);
    process.exit(1);
  }
  await new Promise((r) => setTimeout(r, 250));
}
