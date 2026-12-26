// @vitest-environment node
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

const ROOT = process.cwd();

const read = (path: string): string => readFileSync(resolve(ROOT, path), 'utf8');

const walk = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const path = join(dir, entry.name);
        return entry.isDirectory() ? walk(path) : [path];
    });

const FORBIDDEN_TRACKER_PACKAGES = [
    'posthog-js',
    'mixpanel-browser',
    'amplitude-js',
    '@amplitude/analytics-browser',
    '@segment/analytics-next',
    'react-ga',
    'react-ga4',
    '@vercel/speed-insights',
    'plausible-tracker',
    'hotjar',
    'fullstory',
    '@fullstory/browser',
    'intercom-client',
];

const FORBIDDEN_TRACKER_DOMAINS =
    /\b(google-analytics\.com|googletagmanager\.com|connect\.facebook\.net|doubleclick\.net|analytics\.tiktok\.com|bat\.bing\.com|px\.ads\.linkedin\.com|cdn\.segment\.com|api\.mixpanel\.com|app\.posthog\.com|static\.hotjar\.com|edge\.fullstory\.com)\b/i;

describe('privacy policy: no tracking pixels or third-party analytics trackers', () => {
    it('installs no third-party analytics or tracker packages', () => {
        const pkg = JSON.parse(read('package.json')) as {
            dependencies?: Record<string, string>;
            devDependencies?: Record<string, string>;
        };
        const installed = new Set([...Object.keys(pkg.dependencies ?? {}), ...Object.keys(pkg.devDependencies ?? {})]);
        expect(FORBIDDEN_TRACKER_PACKAGES.filter((name) => installed.has(name))).toEqual([]);
    });

    it('blocks remote tracking pixels via CSP img-src in vercel.json', () => {
        const vercel = JSON.parse(read('vercel.json')) as {
            headers: Array<{ source: string; headers: Array<{ key: string; value: string }> }>;
        };
        const csp = vercel.headers
            .find((rule) => rule.source === '/(.*)')
            ?.headers.find((h) => h.key.toLowerCase() === 'content-security-policy')?.value;
        expect(csp).toBeTruthy();
        const imgSrc = /img-src\s+([^;]+)/i.exec(csp ?? '')?.[1]?.trim();
        expect(imgSrc).toBe("'self' data: blob:");
    });

    it('references no third-party tracker or ad-pixel domains in the app or public assets', () => {
        const files = [
            resolve(ROOT, 'index.html'),
            resolve(ROOT, 'vercel.json'),
            ...[...walk(resolve(ROOT, 'src')), ...walk(resolve(ROOT, 'public'))].filter(
                (file) => /\.(tsx?|m?js|css|html|svg)$/.test(file) && !/\.test\.tsx?$/.test(file),
            ),
        ];
        const offenders = files
            .filter((file) => FORBIDDEN_TRACKER_DOMAINS.test(readFileSync(file, 'utf8')))
            .map((file) => relative(ROOT, file));
        expect(offenders).toEqual([]);
    });
});
