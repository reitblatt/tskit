// JavaScript entrypoint for ace commands: registers the TypeScript loader, then runs bin/console.ts.
// `node ace build` replaces it in the build output.
import '@poppinss/ts-exec'

await import('./bin/console.js')
