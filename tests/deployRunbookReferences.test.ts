import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

const read = (path: string) => readFileSync(path, 'utf8');

const shippedMarkdown = (): string[] =>
    execFileSync('git', ['ls-files', '-z', '*.md'], { encoding: 'utf8' })
        .split('\0')
        .filter((path) => path.length > 0 && !path.includes('/vendor/'));

const between = (text: string, start: string, end: string): string => {
    const at = text.indexOf(start);
    if (at < 0) return '';
    const rest = text.slice(at);
    const stop = rest.indexOf(end, start.length);
    return stop < 0 ? rest : rest.slice(0, stop);
};

const removedSectionCite = (line: string): string | null => {
    if (/status table/i.test(line)) return 'status table';
    if (/\brecords five\b/.test(line)) return 'records five';
    if (/passed 2026-08-27/.test(line)) return 'passed 2026-08-27';
    if (/§6(?![A-Za-z0-9])/.test(line) && /smoke test/i.test(line) && /header|Origin|predates/i.test(line)) {
        return '§6 smoke test';
    }
    return null;
};

describe('removed runbook sections leave no dangling references', () => {
    it('does not cite the deleted status table or a §6 checkout smoke test', () => {
        const hits = shippedMarkdown().flatMap((path) =>
            read(path)
                .split('\n')
                .flatMap((line, index) => {
                    const cite = removedSectionCite(line);
                    return cite ? [`${path}:${index + 1} (${cite}): ${line.trim()}`] : [];
                }),
        );
        expect(hits).toEqual([]);
    });

    it('keeps the live-flip origin check, the webhook subscription step, and smoke-row cleanup', () => {
        const deploy = read('DEPLOY.md');
        const smoke = between(deploy, '## 6. Smoke test', '\n## 7.');
        expect(smoke).toContain("email like 'cleffy-smoke-%'");
        expect(smoke).not.toContain('Checkout session created');
        expect(smoke).not.toContain('Run end to end against the live stack');

        const verifying = between(deploy, '### Verifying', '\n## 1. Stripe Customer portal');
        expect(verifying).toContain('Origin: https://cleffy.io');
        expect(verifying).toContain('unknown_origin');
        expect(verifying).not.toMatch(/smoke test/i);
        expect(verifying).not.toContain('§6');

        expect(deploy).toContain('all nine events in');
        expect(deploy).toContain('_Stripe webhook events_');
        expect(deploy).toContain('`charge.refunded`');
        expect(deploy).toContain('covers smoke-row cleanup');
    });

    it('documents the Google and Azure callbacks and allows the delete re-auth redirect', () => {
        const oauth = between(read('DEPLOY.md'), '## 8a.', '\n## 9.');
        expect(oauth).toContain('https://jibgwgosihadbjgxdsfe.supabase.co/auth/v1/callback');
        expect(oauth).toContain('https://qdbnlrgylelelvwbkvnm.supabase.co/auth/v1/callback');
        expect(oauth).toContain('https://www.cleffy.io/auth/callback');
        expect(oauth).toContain('https://www.cleffy.io/account?reauth=delete');
        expect(oauth).toMatch(/Max must check/);
        expect(oauth).not.toContain('already covers');
        expect(oauth).toContain("Max's dashboard");
        expect(oauth).not.toContain('secret = "');

        const config = read('supabase/config.toml');
        const devAt = config.indexOf('\n[remotes.dev]\n');
        expect(devAt).toBeGreaterThan(-1);
        const local = config.slice(0, devAt);
        const dev = config.slice(devAt);
        expect(local).toContain('"http://localhost:5173/account?reauth=delete"');
        expect(local).toContain('"http://localhost:4173/account?reauth=delete"');
        expect(dev).toContain('"https://dev.cleffy.io/account?reauth=delete"');
    });

    it('names the canonical www returns wherever it gives production auth redirects', () => {
        const productionRedirect = /https:\/\/cleffy\.io(\/\*\*|\/auth\/callback)/;
        const paragraphs = [...shippedMarkdown(), 'supabase/config.toml'].flatMap((path) =>
            read(path)
                .split(/\n\s*\n/)
                .filter((paragraph) => productionRedirect.test(paragraph))
                .map((paragraph) => ({ path, paragraph })),
        );
        expect(paragraphs.length).toBeGreaterThan(0);
        const missing = paragraphs
            .filter(({ paragraph }) => !paragraph.includes('https://www.cleffy.io/auth/callback'))
            .map(({ path, paragraph }) => `${path}: ${paragraph.trim().slice(0, 120)}`);
        expect(missing).toEqual([]);
    });
});
