import type { BeforeSend } from '@vercel/analytics/react';

import { routePatternOf } from '@/app/routePatterns';

const SHARE_ROUTES: ReadonlySet<string> = new Set(['/join/:token', '/s']);

/**
 * Page views report the route pattern a path matches (`/doc/:documentId`), never
 * the path, query or hash, which can carry record ids, join codes or auth tokens.
 * Share-link visits and paths no route declares are not reported at all.
 */
export const redactPageView: BeforeSend = (event) => {
    const url = new URL(event.url);
    const pattern = routePatternOf(url.pathname);
    if (pattern === '*' || SHARE_ROUTES.has(pattern)) return null;
    return { ...event, url: url.origin + pattern };
};
