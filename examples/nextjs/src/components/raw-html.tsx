/**
 * Markup from @tskit/ui's SSR helpers (`reportButtonHtml`, `elementHtml`, ...). React doesn't
 * hydrate inside it, so the Web Components own their DOM.
 */
export function RawHtml({ html, className }: { html: string; className?: string }) {
  return <div className={className} dangerouslySetInnerHTML={{ __html: html }} />;
}
