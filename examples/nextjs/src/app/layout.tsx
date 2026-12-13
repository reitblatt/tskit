import type { Metadata } from 'next';
import type { ReactNode } from 'react';

import './globals.css';

export const metadata: Metadata = {
  title: { template: '%s · tskit example', default: 'tskit example' },
  other: { 'tskit-base': '/tskit' },
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <head>
        {/* uiScript(): the @tskit/ui Web Components, served by app/tskit/[...path]. */}
        <script type="module" src="/tskit/ui/elements.js" />
      </head>
      <body>{children}</body>
    </html>
  );
}
