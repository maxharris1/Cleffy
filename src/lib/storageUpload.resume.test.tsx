import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const project = vi.hoisted(() => ({ url: '' }));

vi.mock('@/lib/supabase', () => ({
    getSupabase: () => ({
        auth: { getSession: () => Promise.resolve({ data: { session: { access_token: 'token' } } }) },
    }),
    requireSupabaseConfig: () => ({ url: project.url, anonKey: 'anon' }),
}));

// Vitest resolves the package to its Node build, which remembers no uploads.
// The browser build is what ships, and what resumes from localStorage.
const BROWSER_BUILD = '../../node_modules/tus-js-client/lib.esm/browser/index.js';
vi.mock('tus-js-client', () => import(/* @vite-ignore */ BROWSER_BUILD));

import { uploadPdfToStorage } from '@/lib/storageUpload';

const MIB = 1024 * 1024;

interface ServerUpload {
    objectName: string;
    size: number;
    received: number;
}

/** A resumable (TUS) endpoint: each upload keeps the object path it was created with. */
const uploads: ServerUpload[] = [];
/** Refuse the next chunk that would start at or past this offset, as a dropped session would. */
let refuseFrom: number | null = null;

const objectNameOf = (metadata: string): string => {
    const entry = metadata.split(',').find((part) => part.startsWith('objectName '));
    return Buffer.from(entry?.split(' ')[1] ?? '', 'base64').toString();
};

const server: Server = createServer((req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', '*, authorization');
    res.setHeader('Access-Control-Allow-Methods', 'POST, PATCH, HEAD');
    res.setHeader('Access-Control-Expose-Headers', '*');
    res.setHeader('Tus-Resumable', '1.0.0');
    let bytes = 0;
    req.on('data', (chunk: Buffer) => (bytes += chunk.length));
    req.on('end', () => {
        if (req.method === 'OPTIONS') {
            res.writeHead(204).end();
            return;
        }
        if (req.method === 'POST') {
            uploads.push({
                objectName: objectNameOf(String(req.headers['upload-metadata'])),
                size: Number(req.headers['upload-length']),
                received: 0,
            });
            res.writeHead(201, { Location: `${project.url}/upload/${uploads.length - 1}` }).end();
            return;
        }
        const upload = uploads[Number(req.url?.split('/').pop())];
        if (!upload) {
            res.writeHead(404).end();
            return;
        }
        if (req.method === 'HEAD') {
            res.writeHead(200, { 'Upload-Offset': upload.received, 'Upload-Length': upload.size }).end();
            return;
        }
        if (refuseFrom !== null && upload.received >= refuseFrom) {
            refuseFrom = null;
            res.writeHead(403).end();
            return;
        }
        upload.received += bytes;
        res.writeHead(204, { 'Upload-Offset': upload.received }).end();
    });
});

/** Object paths holding a whole file. */
const stored = () => uploads.filter((upload) => upload.received === upload.size).map((upload) => upload.objectName);

const scan = () => new File([new Uint8Array(7 * MIB)], 'sonata.pdf', { type: 'application/pdf', lastModified: 1 });

/** An upload that stops after its first 6 MB chunk. */
const interruptedUpload = async (path: string, file: File) => {
    refuseFrom = 6 * MIB;
    await expect(uploadPdfToStorage(path, file)).rejects.toThrow();
};

beforeAll(async () => {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    project.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => new Promise((resolve) => server.close(resolve)));

beforeEach(() => {
    uploads.length = 0;
    refuseFrom = null;
    localStorage.clear();
});

afterEach(() => vi.restoreAllMocks());

describe('uploading a large PDF again', () => {
    it('sends a retried file to the new score, not the interrupted one', async () => {
        const file = scan();
        await interruptedUpload('first/original.pdf', file);

        await uploadPdfToStorage('second/original.pdf', file);

        expect(stored()).toEqual(['second/original.pdf']);
    });

    it('resumes an interrupted upload to the same path', async () => {
        const file = scan();
        await interruptedUpload('doc/original.pdf', file);

        await uploadPdfToStorage('doc/original.pdf', file);

        expect(uploads).toHaveLength(1);
        expect(stored()).toEqual(['doc/original.pdf']);
    });

    it('sends the file again once an earlier upload of it finished', async () => {
        const file = scan();
        await uploadPdfToStorage('doc/original.pdf', file);
        await uploadPdfToStorage('doc/original.pdf', file);

        expect(stored()).toEqual(['doc/original.pdf', 'doc/original.pdf']);
    });

    it('uploads from the start when the earlier attempts cannot be read', async () => {
        const file = scan();
        await interruptedUpload('doc/original.pdf', file);
        vi.spyOn(Storage.prototype, 'key').mockImplementation(() => {
            throw new Error('storage unavailable');
        });

        await uploadPdfToStorage('doc/original.pdf', file);

        expect(stored()).toEqual(['doc/original.pdf']);
    });
});
