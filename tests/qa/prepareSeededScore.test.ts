import { execFile } from 'node:child_process';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

import { PDFDocument } from 'pdf-lib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const SCRIPT = 'scripts/qa/prepare-seeded-score.mjs';
const OWNER_ID = 'a0000000-0000-4000-8000-000000000012';
const DOCUMENT_ID = 'b0000000-0000-4000-8000-000000000011';
const OBJECT_PATH = `/storage/v1/object/authenticated/scores/${DOCUMENT_ID}/original.pdf`;
const ANON_KEY = ['e30', Buffer.from(JSON.stringify({ role: 'anon' })).toString('base64url'), 'sig'].join('.');

type Stub = {
    email: string;
    object: Buffer | null;
    uploads: number;
    objectGet?: (res: ServerResponse) => void;
};

const readBody = async (req: IncomingMessage) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    return Buffer.concat(chunks);
};

const sendJson = (res: ServerResponse, status: number, value: unknown) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(value));
};

describe(SCRIPT, () => {
    let server: Server;
    let stub: Stub;
    let origin: string;

    beforeEach(async () => {
        stub = { email: 'qa-one-score@cleffy.test', object: null, uploads: 0 };
        server = createServer((req, res) => {
            void (async () => {
                const url = new URL(req.url ?? '/', 'http://stub');
                const body = await readBody(req);
                if (url.pathname === '/auth/v1/token') {
                    return sendJson(res, 200, { access_token: 'token', user: { id: OWNER_ID, email: stub.email } });
                }
                if (url.pathname === '/rest/v1/documents' && url.searchParams.has('id')) {
                    return sendJson(res, 200, [
                        {
                            id: DOCUMENT_ID,
                            owner_id: OWNER_ID,
                            title: 'Satie — Gymnopédie No. 1 (seed)',
                            storage_path: `${DOCUMENT_ID}/original.pdf`,
                            page_count: 3,
                            archived_at: null,
                        },
                    ]);
                }
                if (url.pathname === '/rest/v1/document_members') return sendJson(res, 200, [{ role: 'owner' }]);
                if (url.pathname === '/rest/v1/documents') return sendJson(res, 200, [{ id: DOCUMENT_ID }]);
                if (url.pathname === OBJECT_PATH) {
                    if (stub.objectGet) return stub.objectGet(res);
                    if (!stub.object) return sendJson(res, 400, { statusCode: '404', error: 'not_found' });
                    res.writeHead(200, { 'Content-Type': 'application/pdf' });
                    return res.end(stub.object);
                }
                if (req.method === 'POST' && url.pathname === `/storage/v1/object/scores/${DOCUMENT_ID}/original.pdf`) {
                    stub.uploads++;
                    stub.object = body;
                    return sendJson(res, 200, { Key: 'ok' });
                }
                sendJson(res, 500, { error: `unexpected ${req.method} ${url.pathname}` });
            })();
        });
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });

    afterEach(async () => {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
    });

    const runScript = (...args: string[]) =>
        new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
            execFile(
                process.execPath,
                [SCRIPT, ...args],
                {
                    env: {
                        PATH: process.env.PATH ?? '',
                        CLEFFY_LOCAL_SUPABASE_URL: origin,
                        CLEFFY_LOCAL_ANON_KEY: ANON_KEY,
                    },
                },
                (error, stdout, stderr) => resolve({ code: error ? Number(error.code) : 0, stdout, stderr }),
            );
        });

    const result = (stdout: string) => JSON.parse(stdout.trim()) as Record<string, unknown>;

    it('provisions once, then verifies the untouched fixture', { timeout: 30_000 }, async () => {
        expect(result((await runScript()).stdout)).toMatchObject({ status: 'provisioned', writes: 1 });
        expect(result((await runScript()).stdout)).toMatchObject({ status: 'already_prepared', writes: 0 });
        const verify = await runScript('--verify');
        expect(verify.code).toBe(0);
        expect(result(verify.stdout)).toMatchObject({ status: 'verified' });
        expect(stub.uploads).toBe(1);
    });

    it('reports a fixture with a damaged content stream as corrupt', { timeout: 30_000 }, async () => {
        await runScript();
        const bytes = Buffer.from(stub.object as Buffer);
        const at = bytes.indexOf('stream\n') + 7;
        bytes.writeUInt8(bytes.readUInt8(at) ^ 0xff, at);
        stub.object = bytes;

        const verify = await runScript('--verify');

        expect(result(verify.stdout)).toMatchObject({ status: 'setup_failure', code: 'corrupt' });
        expect(verify.code).toBe(1);
    });

    it('reports a complete body that ends before the page tree as corrupt', { timeout: 30_000 }, async () => {
        await runScript();
        const bytes = stub.object as Buffer;
        stub.object = bytes.subarray(0, bytes.indexOf('11 0 obj'));

        const verify = await runScript('--verify');

        expect(result(verify.stdout)).toMatchObject({ status: 'setup_failure', code: 'corrupt' });
        expect(verify.code).toBe(1);
    });

    it('reports a content stream missing its tail as corrupt', { timeout: 30_000 }, async () => {
        await runScript();
        const bytes = stub.object as Buffer;
        stub.object = Buffer.concat([bytes.subarray(0, 120), bytes.subarray(519)]);

        const verify = await runScript('--verify');

        expect(result(verify.stdout)).toMatchObject({ status: 'setup_failure', code: 'corrupt' });
        expect(verify.code).toBe(1);
    });

    it('still refuses an intact three-page PDF that is not the fixture', { timeout: 30_000 }, async () => {
        const other = await PDFDocument.create();
        for (let n = 0; n < 3; n++) other.addPage().drawText(`other ${n}`);
        stub.object = Buffer.from(await other.save());

        const verify = await runScript('--verify');

        expect(result(verify.stdout)).toMatchObject({ status: 'refused', code: 'unrelated_existing_object' });
        expect(verify.code).toBe(2);
    });

    it('reports a body cut off mid-transfer as inaccessible', { timeout: 30_000 }, async () => {
        stub.objectGet = (res) => {
            res.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Length': '9000' });
            res.write('start');
            setTimeout(() => res.destroy(), 40);
        };

        const verify = await runScript('--verify');

        expect(result(verify.stdout)).toMatchObject({ status: 'setup_failure', code: 'inaccessible' });
        expect(verify.code).toBe(1);
    });

    it('refuses a session whose email is not the fixture owner before uploading', { timeout: 30_000 }, async () => {
        stub.email = 'different@example.test';

        const prepare = await runScript();

        expect(result(prepare.stdout)).toMatchObject({ status: 'refused', code: 'wrong_identity', writes: 0 });
        expect(prepare.code).toBe(2);
        expect(stub.uploads).toBe(0);
    });
});
