#!/usr/bin/env node
// Waits until a URL answers below 500 (a second E2E instance starts once the first has reset the database).
const url = process.argv[2];
const deadline = Date.now() + Number(process.argv[3] ?? 60_000);
for (;;) {
  try {
    if ((await fetch(url)).status < 500) break;
  } catch {
    // Not listening yet.
  }
  if (Date.now() > deadline) {
    console.error(`${url} did not answer in time`);
    process.exit(1);
  }
  await new Promise((r) => setTimeout(r, 250));
}
