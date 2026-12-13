// Next.js has no `exports` map, so NodeNext resolution finds its subpaths only with the file
// extension. The bundler that loads this package (Next.js's) resolves `next/navigation` itself, to
// the build for the route handler's layer; `next/navigation.js` would bypass that.
declare module 'next/navigation' {
  export { forbidden } from 'next/navigation.js';
}
