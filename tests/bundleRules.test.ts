import { describe, expect, it } from 'vitest';

import { bundleProblems, VIEWER_GZIP_BUDGET } from '../scripts/ci/bundleRules.mjs';

const FAKE = '/repo/node_modules/fake-indexeddb/build/esm/index.js';
const VIEWER = '/repo/src/features/share/LinkViewerPage.tsx';

type Chunk = { isEntry: boolean; imports: string[]; dynamicImports: string[]; modules: string[] };
const chunk = (over: Partial<Chunk> = {}): Chunk => ({
    isEntry: false,
    imports: [],
    dynamicImports: [],
    modules: [],
    ...over,
});
const small = () => 1000;

const good = (): Record<string, Chunk> => ({
    'index.js': chunk({ isEntry: true, dynamicImports: ['ShareLinkPage.js'] }),
    'ShareLinkPage.js': chunk({ dynamicImports: ['LinkViewerPage.js'] }),
    'LinkViewerPage.js': chunk({ modules: [VIEWER, FAKE] }),
    'ViewerPage.js': chunk({ modules: ['/repo/src/features/viewer/ViewerPage.tsx'] }),
});

describe('bundleProblems', () => {
    it('passes fake-indexeddb in the lazy /s viewer chunk', () => {
        expect(bundleProblems({ chunks: good() }, small)).toEqual([]);
    });

    it('fails fake-indexeddb in the entry or a chunk it imports statically', () => {
        const chunks = good();
        chunks['index.js'] = chunk({ isEntry: true, imports: ['vendor.js'], dynamicImports: ['ShareLinkPage.js'] });
        chunks['vendor.js'] = chunk({ modules: [FAKE] });
        expect(bundleProblems({ chunks }, small)).toEqual([
            'fake-indexeddb is in vendor.js, which loads with the entry.',
        ]);
    });

    it('fails fake-indexeddb in a chunk other pages load too', () => {
        const chunks = good();
        chunks['LinkViewerPage.js'] = chunk({ modules: [VIEWER], imports: ['shared.js'] });
        chunks['shared.js'] = chunk({ modules: [FAKE] });
        chunks['index.js'] = chunk({ isEntry: true, dynamicImports: ['ShareLinkPage.js', 'Library.js'] });
        chunks['Library.js'] = chunk({ imports: ['shared.js'] });
        expect(bundleProblems({ chunks }, small)).toEqual([
            'fake-indexeddb is in shared.js, outside the /s viewer chunk.',
        ]);
    });

    it('passes a split chunk only the viewer loads', () => {
        const chunks = good();
        chunks['LinkViewerPage.js'] = chunk({ modules: [VIEWER], imports: ['fake.js'] });
        chunks['fake.js'] = chunk({ modules: [FAKE] });
        expect(bundleProblems({ chunks }, small)).toEqual([]);
    });

    it('fails when the viewer has no chunk of its own, or is over budget', () => {
        const chunks = good();
        expect(bundleProblems({ chunks }, () => VIEWER_GZIP_BUDGET + 1)).toEqual([
            `The /s viewer chunk is ${VIEWER_GZIP_BUDGET + 1} bytes gzipped, over its ${VIEWER_GZIP_BUDGET}-byte budget.`,
        ]);
        delete chunks['LinkViewerPage.js'];
        expect(bundleProblems({ chunks }, small)[0]).toMatch(/not its own lazy chunk/);
    });

    it('fails pdf-lib in a chunk the viewer loads statically, and passes it behind a dynamic import', () => {
        const chunks = good();
        const page = chunks['ViewerPage.js']!;
        chunks['pdf-lib.js'] = chunk({ modules: ['/repo/node_modules/pdf-lib/es/index.js'] });
        chunks['ViewerPage.js'] = { ...page, dynamicImports: ['pdf-lib.js'] };
        expect(bundleProblems({ chunks }, small)).toEqual([]);

        chunks['ViewerPage.js'] = { ...page, imports: ['pdf-lib.js'] };
        expect(bundleProblems({ chunks }, small)).toEqual([
            'pdf-lib is in pdf-lib.js, which src/features/viewer/ViewerPage.tsx loads statically.',
        ]);
    });

    it('fails when no chunk holds the viewer page, so a rename cannot switch its rule off', () => {
        const chunks = good();
        delete chunks['ViewerPage.js'];
        expect(bundleProblems({ chunks }, small)).toEqual([
            'No chunk holds src/features/viewer/ViewerPage.tsx: update its rule in scripts/ci/bundleRules.mjs.',
        ]);
    });
});
