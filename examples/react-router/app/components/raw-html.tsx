import type { HTMLAttributes } from 'react';

/**
 * Markup from @tskit/ui's SSR helpers (`reportButtonHtml`, `moderationNoticeHtml`, ...), rendered by
 * the loaders: the helpers' module is server-only. React leaves the element's children alone, so
 * the Web Components own their DOM.
 */
export function RawHtml({ html, ...props }: { html: string } & Omit<HTMLAttributes<HTMLDivElement>, 'dangerouslySetInnerHTML' | 'children'> & { 'data-testid'?: string }) {
  return <div {...props} dangerouslySetInnerHTML={{ __html: html }} />;
}
