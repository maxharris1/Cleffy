import { resolve } from 'node:path';

import { build } from 'vite';
import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => {
    vi.unstubAllEnvs();
});

const playalongEntries = ['playback/TransportBar', 'playback/studio/Studio'];

it.each([undefined, '0', '1'])(
    'ships lazy Play-along entries only when enabled (VITE_FEATURE_PLAYALONG=%s)',
    async (flag) => {
        vi.stubEnv('NODE_ENV', 'production');
        vi.stubEnv('VITE_FEATURE_PLAYALONG', flag);

        const result = await build({
            configFile: false,
            envDir: false,
            mode: 'production',
            logLevel: 'silent',
            resolve: { alias: { '@': resolve('src') } },
            build: {
                write: false,
                lib: { entry: 'src/features/viewer/ViewerPage.tsx', formats: ['es'] },
                rolldownOptions: {
                    external: (id, importer) =>
                        !!importer && !playalongEntries.some((entry) => id.replace(/\.tsx$/, '').endsWith(entry)),
                },
            },
        });

        const [bundle] = Array.isArray(result) ? result : [result];
        if (!bundle || !('output' in bundle)) throw new Error('Expected a production bundle');
        const chunks = bundle.output.filter((file) => file.type === 'chunk');
        const shipped = playalongEntries.filter((entry) =>
            chunks.some((chunk) => chunk.moduleIds.some((id) => id.endsWith(`/${entry}.tsx`))),
        );
        expect(shipped).toEqual(flag === '1' ? playalongEntries : []);
        if (flag === '1') {
            const lazyEntries = chunks.filter((chunk) => chunk.isDynamicEntry).map((chunk) => chunk.facadeModuleId);
            for (const entry of playalongEntries) {
                expect(lazyEntries).toContainEqual(expect.stringContaining(`/${entry}.tsx`));
            }
        }
    },
);
