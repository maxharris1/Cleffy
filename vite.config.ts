/// <reference types="vitest/config" />
import { createReadStream, cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, URL } from 'node:url';

import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig, loadEnv, type Plugin } from 'vite';
import { VitePWA } from 'vite-plugin-pwa';

import { DEMO_SCORE_CACHE_PATTERN } from './src/features/demo/demoScore';
import { PDFJS_ASSET_DIRS, type PdfjsAssetDir } from './src/features/viewer/pdf/pdfjsAssets';
import {
    SUPABASE_PRECONNECT_SCRIPT_PATH,
    supabasePreconnectPlan,
    supabasePreconnectScript,
    type SupabasePreconnectPlan,
} from './src/lib/supabasePreconnectOrigins';

/**
 * Lazy chunks of features switched off for this release (src/lib/features.ts).
 * The service worker precaches every JS chunk, so a gated feature's chunk must
 * also stay out of the precache — otherwise every install downloads code that
 * nothing in the build can reach. Flags are read the way the client build reads
 * them (process env over `.env.production`); only a production build registers
 * the service worker, so that is the env that matters here.
 */
const releaseFlags = loadEnv('production', process.cwd(), 'VITE_FEATURE_');
const GATED_CHUNK_IGNORES = [
    ...(releaseFlags['VITE_FEATURE_PLAYALONG'] === '1' ? [] : ['**/assets/TransportBar-*.js', '**/assets/Studio-*.js']),
    ...(releaseFlags['VITE_FEATURE_FINGERING'] === '1' ? [] : ['**/assets/FingeringFlow-*.js']),
    // The signed-out link viewer (with fake-indexeddb): members never need it offline.
    '**/assets/LinkViewerPage-*.js',
];

/**
 * Writes each output chunk's modules and imports to
 * node_modules/.cache/bundle-modules.json (outside dist, so it never ships)
 * for scripts/ci/check-bundle.mjs.
 */
const bundleModulesPlugin = (): Plugin => ({
    name: 'cleffy-bundle-modules',
    apply: 'build',
    generateBundle(_options, bundle) {
        const chunks: Record<
            string,
            { isEntry: boolean; imports: string[]; dynamicImports: string[]; modules: string[] }
        > = {};
        for (const output of Object.values(bundle)) {
            if (output.type === 'chunk') {
                chunks[output.fileName] = {
                    isEntry: output.isEntry,
                    imports: output.imports,
                    dynamicImports: output.dynamicImports,
                    modules: Object.keys(output.modules),
                };
            }
        }
        const dir = path.resolve('node_modules/.cache');
        mkdirSync(dir, { recursive: true });
        writeFileSync(path.join(dir, 'bundle-modules.json'), JSON.stringify({ chunks }));
    },
});

// ngrok / tunnel hosts allowed to reach the dev + preview servers.
const TUNNEL_HOSTS = ['.ngrok-free.app', '.ngrok.app', '.ngrok.dev', '.trycloudflare.com'];

const PDFJS_DIST = fileURLToPath(new URL('./node_modules/pdfjs-dist', import.meta.url));

const CONTENT_TYPES: Record<string, string> = {
    '.wasm': 'application/wasm',
    '.js': 'application/javascript',
    '.bcmap': 'application/octet-stream',
    '.pfb': 'application/octet-stream',
    '.ttf': 'font/ttf',
    '.icc': 'application/vnd.iccprofile',
};

/**
 * Serve (dev) and copy (build) the pdf.js data directories listed in
 * pdfjsAssets.ts — WASM decoders, CMaps, standard fonts, ICC profile — so the
 * worker fetches them from our own origin. Excluded files (the unused
 * document-JS interpreter) are neither served nor copied.
 */
const pdfjsAssetsPlugin = (): Plugin => {
    const dirs = Object.values(PDFJS_ASSET_DIRS).map((dir: PdfjsAssetDir) => ({
        ...dir,
        root: path.join(PDFJS_DIST, dir.source),
    }));
    return {
        name: 'pdfjs-assets',
        configureServer(server) {
            server.middlewares.use((req, res, next) => {
                const dir = dirs.find((d) => req.url?.startsWith(d.publicPath));
                if (!req.url || !dir) {
                    next();
                    return;
                }
                const notFound = () => {
                    res.statusCode = 404;
                    res.end('Not found');
                };
                // Strip query string (cache busters) and map onto node_modules/pdfjs-dist/<dir>.
                // A malformed escape (`%E0`) is a missing file, not a server error.
                let rel: string;
                try {
                    rel = decodeURIComponent(req.url.slice(dir.publicPath.length).split('?')[0] ?? '');
                } catch {
                    notFound();
                    return;
                }
                const filePath = path.resolve(dir.root, rel);
                if (
                    !filePath.startsWith(dir.root + path.sep) ||
                    dir.exclude.includes(path.basename(filePath)) ||
                    !existsSync(filePath)
                ) {
                    notFound();
                    return;
                }
                const type = CONTENT_TYPES[path.extname(filePath)];
                if (type) {
                    res.setHeader('Content-Type', type);
                }
                createReadStream(filePath).pipe(res);
            });
        },
        writeBundle(outputOptions) {
            const outDir = outputOptions.dir ?? 'dist';
            for (const dir of dirs) {
                cpSync(dir.root, path.join(outDir, dir.publicPath), {
                    recursive: true,
                    filter: (source) => !dir.exclude.includes(path.basename(source)),
                });
            }
        },
    };
};

/**
 * Preconnect to the one Supabase project this page will use. With an explicit
 * `VITE_SUPABASE_URL` that is a static `<link rel="preconnect">`. The release
 * build sets only `_PROD` and `_DEV` and the hostname picks at runtime (see
 * src/lib/supabase.ts), which a static index.html cannot know — naming both
 * made dev.cleffy.io open a connection to production on every load — so it
 * gets a tiny same-origin script instead, loaded `async` beside the app bundle,
 * that adds the link for its own host before the bundle has arrived.
 */
const supabasePreconnectPlugin = (): Plugin => {
    let plan: SupabasePreconnectPlan = { kind: 'none' };
    const script = (): string => (plan.kind === 'by-host' ? supabasePreconnectScript(plan) : '');
    return {
        name: 'supabase-preconnect',
        configResolved(config) {
            const env = loadEnv(config.mode, config.envDir ?? process.cwd(), 'VITE_');
            plan = supabasePreconnectPlan(env);
        },
        configureServer(server) {
            server.middlewares.use((req, res, next) => {
                if (plan.kind !== 'by-host' || req.url?.split('?')[0] !== SUPABASE_PRECONNECT_SCRIPT_PATH) {
                    next();
                    return;
                }
                res.setHeader('Content-Type', 'application/javascript');
                res.end(script());
            });
        },
        generateBundle() {
            if (plan.kind === 'by-host') {
                this.emitFile({
                    type: 'asset',
                    fileName: SUPABASE_PRECONNECT_SCRIPT_PATH.slice(1),
                    source: script(),
                });
            }
        },
        transformIndexHtml() {
            switch (plan.kind) {
                case 'static':
                    return [
                        {
                            tag: 'link',
                            attrs: { rel: 'preconnect', href: plan.origin, crossorigin: '' },
                            injectTo: 'head-prepend' as const,
                        },
                    ];
                case 'by-host':
                    return [
                        {
                            tag: 'script',
                            attrs: { src: SUPABASE_PRECONNECT_SCRIPT_PATH, async: true },
                            injectTo: 'head-prepend' as const,
                        },
                    ];
                case 'none':
                    return [];
                default: {
                    const _exhaustive: never = plan;
                    return _exhaustive;
                }
            }
        },
    };
};

/**
 * Build-time constants for error monitoring (see src/lib/monitoring/index.ts).
 *
 * `__SENTRY_DSN__` is a define rather than an import.meta.env read so that an
 * unset DSN is the literal '' and the minifier drops the SDK import entirely.
 * `__APP_RELEASE__` tags every report with the commit that built it: Vercel
 * provides VERCEL_GIT_COMMIT_SHA to every build, and VITE_SENTRY_RELEASE wins
 * when a release name has to match one uploaded elsewhere (source maps).
 *
 * The test run always compiles monitoring out, whatever a developer's .env
 * holds: vitest must never post a report, and the suite asserts the no-op.
 */
const buildConstantsPlugin = (): Plugin => ({
    name: 'build-constants',
    config(_config, { mode }) {
        const env = loadEnv(mode, process.cwd(), '');
        const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as { version: string };
        const commit = env.VERCEL_GIT_COMMIT_SHA?.slice(0, 12);
        const release = env.VITE_SENTRY_RELEASE || `cleffy@${commit || pkg.version}`;
        return {
            define: {
                __SENTRY_DSN__: JSON.stringify(mode === 'test' ? '' : (env.VITE_SENTRY_DSN ?? '').trim()),
                __APP_RELEASE__: JSON.stringify(release),
            },
        };
    },
});

/**
 * Sonner injects its stylesheet from JS, as an inline <style>, the moment it
 * is imported. The CSP (vercel.json: style-src 'self') refuses that, and it
 * would only duplicate sonner/dist/styles.css, which ui/AppToaster imports as
 * a same-origin file. Drop the injection, and with it a copy of the sheet from
 * the toast chunk. Warns rather than fails if a Sonner upgrade moves it: the
 * cost of a miss is a CSP console error, not a broken toast.
 */
const sonnerStylesPlugin = (): Plugin => ({
    name: 'sonner-styles',
    enforce: 'pre',
    transform(code, id) {
        if (!/[\\/]node_modules[\\/]sonner[\\/]dist[\\/]index\.mjs$/.test(id)) {
            return null;
        }
        const stripped = code.replace(/\n__insertCSS\("(?:[^"\\]|\\.)*"\);/, '\n');
        if (stripped === code) {
            this.warn('sonner: __insertCSS call not found; its inline <style> will be refused by the CSP');
            return null;
        }
        return { code: stripped, map: null };
    },
});

export default defineConfig({
    plugins: [
        react(),
        tailwindcss(),
        sonnerStylesPlugin(),
        bundleModulesPlugin(),
        pdfjsAssetsPlugin(),
        supabasePreconnectPlugin(),
        buildConstantsPlugin(),
        VitePWA({
            registerType: 'autoUpdate',
            // Registered by the app (src/lib/serviceWorker.ts), not the
            // plugin's snippet: a first visit defers the precache until the
            // page's own content has loaded.
            injectRegister: false,
            includeAssets: ['icons/apple-touch-icon.png', 'favicon.svg'],
            manifest: {
                name: 'Cleffy',
                short_name: 'Cleffy',
                description: 'Real-time collaborative sheet music annotation',
                // Keep in sync with the @theme palette in src/index.css (paper) and
                // the theme-color meta in index.html: the browser chrome continues
                // the app's paper header rather than an indigo band above it.
                theme_color: '#f7f5ef',
                background_color: '#f7f5ef',
                display: 'standalone',
                orientation: 'any',
                lang: 'en',
                categories: ['education', 'music'],
                start_url: '/library',
                scope: '/',
                id: '/library',
                icons: [
                    { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png' },
                    { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png' },
                    { src: '/icons/icon-512-maskable.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
                ],
            },
            workbox: {
                // App shell only. Supabase traffic must never be cached by the SW;
                // PDFs are cached as blobs in IndexedDB (see plan §sync), not here.
                globPatterns: ['**/*.{js,css,html,png,svg,woff2,wasm}'],
                // The SMuFL music-text face (~450 KB) serves only the opt-in
                // handwriting → print feature; like the piano samples it is
                // fetched on first use and then kept, not precached. The
                // landing page's handwriting face (Caveat) is for guests, who
                // do not need it offline.
                globIgnores: ['**/fonts/BravuraText.woff2', '**/caveat-*.woff2', ...GATED_CHUNK_IGNORES],
                navigateFallback: '/index.html',
                navigateFallbackDenylist: [/^\/auth\/callback/],
                maximumFileSizeToCacheInBytes: 5 * 1024 * 1024,
                // Piano samples (~0.85 MB) are deliberately NOT precached — they
                // load on first Play and then replay (and work offline) from here.
                runtimeCaching: [
                    {
                        urlPattern: /\/audio\/piano\//,
                        handler: 'CacheFirst',
                        options: {
                            cacheName: 'piano-samples',
                            expiration: { maxEntries: 40 },
                        },
                    },
                    {
                        // pdf.js CMaps / standard fonts / ICC profile: fetched by the
                        // worker only for PDFs that need them, so not precached —
                        // kept after first use so those scores still render offline.
                        urlPattern: /\/pdfjs-(cmaps|standard-fonts|iccs)\//,
                        handler: 'CacheFirst',
                        options: {
                            cacheName: 'pdfjs-data',
                            expiration: { maxEntries: 80 },
                        },
                    },
                    {
                        // The /try demo's score: PDFs are not precached (globPatterns).
                        // Kept from the first load the worker controls — a device's
                        // first visit registers it late (lib/serviceWorker.ts), so that
                        // is usually the second — and from then on the demo opens
                        // offline. Requested as ?v=<doc id> (features/demo/demoScore.ts),
                        // so a new edition is a new entry. PDFs only: vercel.json answers
                        // a missing file with index.html and a 200, which must not be
                        // kept in its place.
                        urlPattern: DEMO_SCORE_CACHE_PATTERN,
                        handler: 'CacheFirst',
                        options: {
                            cacheName: 'demo-score',
                            expiration: { maxEntries: 2 },
                            cacheableResponse: { statuses: [200], headers: { 'content-type': 'application/pdf' } },
                        },
                    },
                    {
                        urlPattern: /\/fonts\/BravuraText\.woff2$/,
                        handler: 'CacheFirst',
                        options: {
                            cacheName: 'music-font',
                            expiration: { maxEntries: 2 },
                        },
                    },
                ],
            },
        }),
    ],
    optimizeDeps: {
        // Only the PDF worker imports this, so the startup scan misses it. Found
        // later, it makes the dev server reload every open page, which empties a
        // half-filled login form.
        include: ['pdfjs-dist/build/pdf.worker.mjs'],
    },
    resolve: {
        alias: {
            '@': fileURLToPath(new URL('./src', import.meta.url)),
        },
    },
    server: {
        allowedHosts: TUNNEL_HOSTS,
    },
    preview: {
        allowedHosts: TUNNEL_HOSTS,
    },
    test: {
        setupFiles: ['./src/test/setup.ts'],
        isolate: true,
        sequence: { shuffle: true },
        // Tests that take under a second alone pass 5 s, Vitest's default, when several
        // agents or a slow CI runner share the CPU, and the whole suite is run again.
        testTimeout: 20_000,
        projects: [
            {
                extends: true,
                test: {
                    name: 'node',
                    environment: 'node',
                    include: ['src/**/*.test.ts', 'tests/**/*.test.ts'],
                },
            },
            {
                extends: true,
                test: {
                    name: 'jsdom',
                    environment: 'jsdom',
                    include: ['src/**/*.test.tsx', 'tests/**/*.test.tsx'],
                },
            },
        ],
    },
});
