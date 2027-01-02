// @vitest-environment node
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

/**
 * Runs the real scripts/qa/drive-example.mjs in Chromium against a stub of the
 * two pages it drives. The library stub repeats what a starter card renders
 * before its thumbnail is cached: the title on the typeset cover and again on
 * the link. LibraryPage.test.tsx pins the link's name in the real app.
 */

const chrome = [process.env.CLEFFY_UI_CHROMIUM, '/usr/bin/google-chrome'].find((path) => path && existsSync(path));

const EMAIL = 'qa-new@cleffy.test';
const LOGIN = `<form action="/library">
    <label>Email <input type="email"></label>
    <label>Password <input type="password"></label>
    <button>Log in</button>
</form>`;
const ACCOUNT_MENU = `<button aria-label="Account menu (${EMAIL})">QA</button>`;
const COVER = '<div aria-hidden="true"><p>Für Elise</p></div>';
const LINK = '<a href="/doc/starter" aria-label="Für Elise (Beethoven, Ludwig van)">Für Elise</a>';
const LIBRARY = `${ACCOUNT_MENU}${COVER}${LINK}`;

describe.skipIf(!chrome && !process.env.CI)('scripts/qa/drive-example.mjs', { timeout: 60_000 }, () => {
    let server: Server;
    let evidence: string;

    beforeEach(async () => {
        evidence = mkdtempSync(join(tmpdir(), 'drive-example-'));
        server = createServer((request, response) => {
            response.setHeader('content-type', 'text/html; charset=utf-8');
            // A form submit appends "?", which the script's /library$ wait rejects.
            if (request.url === '/library?') {
                response.writeHead(303, { location: '/library' }).end();
                return;
            }
            response.end(`<!doctype html>${request.url === '/library' ? LIBRARY : LOGIN}`);
        }).listen(0, '127.0.0.1');
        await once(server, 'listening');
    });

    afterEach(() => {
        server.closeAllConnections();
        server.close();
        rmSync(evidence, { recursive: true, force: true });
    });

    const drive = async () => {
        const child = spawn('node', ['scripts/qa/drive-example.mjs'], {
            env: {
                ...process.env,
                CLEFFY_QA_APP_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
                CLEFFY_QA_EVIDENCE_DIR: evidence,
                CLEFFY_UI_CHROMIUM: chrome,
            },
        });
        let output = '';
        child.stdout.on('data', (chunk) => (output += chunk));
        child.stderr.on('data', (chunk) => (output += chunk));
        const [status] = await once(child, 'close');
        const result: unknown = JSON.parse(readFileSync(join(evidence, 'result.json'), 'utf8'));
        return { status, output, result };
    };

    it('passes when the starter title is on both the cover and the link', async () => {
        const { status, output, result } = await drive();
        expect(output).not.toContain('strict mode violation');
        expect(status, output).toBe(0);
        expect(result).toMatchObject({
            pass: true,
            libraryTitle: 'Für Elise',
            accountMenuLabel: `Account menu (${EMAIL})`,
        });
        expect(existsSync(join(evidence, 'after.png'))).toBe(true);
    });
});
