import type { BeforeSend } from '@vercel/analytics/react';

import { isLinkSessionPath } from '@/features/share/linkPaths';

// Share-link visits must leave nothing behind; queries and hashes can carry join codes or auth tokens.
export const redactPageView: BeforeSend = (event) => {
    const url = new URL(event.url);
    if (isLinkSessionPath(url.pathname)) return null;
    return { ...event, url: url.origin + url.pathname };
};
