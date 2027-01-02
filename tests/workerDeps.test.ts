import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, posix, relative, sep } from 'node:path';

import { createServer, type ViteDevServer } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const NEW_WORKER = /new (?:Shared)?Worker\(\s*new URL\('([^']+)', import\.meta\.url\)/g;

/** Every module the app starts as a worker, as a dev-server URL. */
const workerUrls = (): string[] =>
    readdirSync('src', { recursive: true, encoding: 'utf8' })
        .filter((file) => /(?<!\.test)\.tsx?$/.test(file))
        .flatMap((file) =>
            [...readFileSync(join('src', file), 'utf8').matchAll(NEW_WORKER)].map(([, target = '']) =>
                posix.join(
                    '/src',
                    relative('.', join(dirname(file), target))
                        .split(sep)
                        .join('/'),
                ),
            ),
        )
        .sort();

/**
 * Vite's startup scan does not look inside workers. A package it first meets
 * when a worker starts is bundled then, and every open page reloads. This loads
 * the workers on an empty cache and checks that Vite meets nothing new.
 */
describe('worker dependencies on a cold Vite cache', () => {
    let cacheDir: string;
    let server: ViteDevServer;

    beforeAll(async () => {
        cacheDir = mkdtempSync(join(tmpdir(), 'worker-deps-'));
        server = await createServer({
            cacheDir,
            logLevel: 'silent',
            server: { middlewareMode: true, ws: false, watch: null },
        });
        await server.environments.client.depsOptimizer?.init();
        await server.environments.client.depsOptimizer?.scanProcessing;
    }, 60_000);

    afterAll(async () => {
        await server?.close();
        rmSync(cacheDir, { recursive: true, force: true });
    });

    it('finds the app’s workers', () => {
        expect(workerUrls()).toEqual([
            '/src/features/export/exportWorker.ts',
            '/src/features/import/detectWorker.ts',
            '/src/features/import/rebuildWorker.ts',
            '/src/features/viewer/pdf/pdfWorkerEntry.ts',
        ]);
    });

    it('are all bundled at startup, so no worker reloads the page', { timeout: 60_000 }, async () => {
        const client = server.environments.client;
        const optimizer = client.depsOptimizer!;
        const known = new Set(optimizer.metadata.depInfoList.map((dep) => dep.id));
        expect(known).toContain('react');

        const seen = new Set<string>();
        const visit = async (url: string): Promise<void> => {
            if (seen.has(url) || !url.startsWith('/src/')) return;
            seen.add(url);
            await client.transformRequest(url);
            const module = await client.moduleGraph.getModuleByUrl(url);
            await Promise.all([...(module?.importedModules ?? [])].map((imported) => visit(imported.url)));
        };
        await Promise.all(workerUrls().map(visit));

        const foundLate = optimizer.metadata.depInfoList.map((dep) => dep.id).filter((id) => !known.has(id));
        expect(foundLate).toEqual([]);
    });
});
