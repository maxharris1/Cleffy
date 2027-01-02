import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

const read = (path: string) => readFileSync(path, 'utf8');

const allowlistRows = (): Map<string, string> => {
    const doc = read('docs/qa-lane.md');
    const section = doc.slice(doc.indexOf('## Network allowlist'), doc.indexOf('## Score scanning'));
    return new Map(
        [...section.matchAll(/^\| `([^`]+)` +\| (.+?) +\|$/gm)].map(([, host = '', why = '']) => [host, why] as const),
    );
};

const hostsIn = (text: string): string[] =>
    [...text.matchAll(/['"]https:\/\/([a-z0-9.-]+)/g)].map(([, host = '']) => host);

const expectedReasons: Record<string, RegExp> = {
    'api.stripe.com': /Stripe API/,
    'stripe-cli.stripe.com': /websocket `stripe listen`/,
    'stripecli-ws-nw.stripe.com': /regional websocket/,
    'api.resend.com': /mail/,
    'challenges.cloudflare.com': /Turnstile/,
    'api.anthropic.com': /`analyze-notes`/,
    'github.com': /^Stripe CLI and the Supabase CLI's native services, from GitHub Releases\.$/,
    'release-assets.githubusercontent.com': /after GitHub's redirect/,
    'api.github.com': /^Supabase CLI update notice\.$/,
    'eu.i.posthog.com': /^Supabase CLI telemetry/,
    'registry.npmjs.org': /the Supabase CLI and Deno installs/,
    'cdn.playwright.dev': /Chromium/,
    'storage.googleapis.com': /^New\. Chromium and headless shell, after `cdn\.playwright\.dev`'s redirect\.$/,
    'playwright.download.prss.microsoft.com': /^ffmpeg, after `cdn\.playwright\.dev`'s redirect\.$/,
    'imslp.org': /IMSLP/,
};

describe('docs/qa-lane.md network allowlist', () => {
    it('lists exactly the hosts the lane calls, each with the reason it calls it', () => {
        const rows = allowlistRows();
        expect([...rows.keys()].sort()).toEqual(Object.keys(expectedReasons).sort());
        for (const [host, reason] of Object.entries(expectedReasons)) expect(rows.get(host), host).toMatch(reason);
    });

    it('covers every download host in cloud-setup.sh and installs the Supabase CLI from npm', () => {
        const setup = read('scripts/qa/cloud-setup.sh');
        const rows = allowlistRows();
        for (const host of hostsIn(setup)) expect(rows.has(host), host).toBe(true);
        expect(setup).toMatch(/^ {4}install_cli supabase "\$SUPABASE_VERSION"$/m);
        expect(rows.get('registry.npmjs.org')).toContain('Supabase CLI');
    });

    it('covers the hosts the edge functions call in a lane', () => {
        const rows = allowlistRows();
        const sources = [
            'supabase/functions/_shared/resendDelivery.ts',
            'supabase/functions/resend-inbound/index.ts',
            'supabase/functions/_shared/turnstile.ts',
            'supabase/functions/_shared/imslpDownload.ts',
        ];
        for (const path of sources) {
            for (const host of hostsIn(read(path))) expect(rows.has(host), `${path}: ${host}`).toBe(true);
        }
    });
});
