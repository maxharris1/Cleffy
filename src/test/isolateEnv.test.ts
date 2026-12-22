import { spawnSync } from 'node:child_process';

import { expect, it } from 'vitest';

const viteSettings = () =>
    [...Object.keys(import.meta.env), ...Object.keys(process.env)].filter((name) => name.startsWith('VITE_'));

it('tests start without VITE_ settings', () => {
    expect(viteSettings()).toEqual([]);
    expect(import.meta.env['VITE_TURNSTILE_SITE_KEY']).toBeUndefined();
});

it.skipIf(process.env.CLEFFY_ISOLATE_ENV_CHILD)(
    'a shell that sets hosted VITE_ settings does not leak them into tests',
    { timeout: 60_000 },
    () => {
        const run = spawnSync(
            process.execPath,
            [
                'node_modules/vitest/vitest.mjs',
                'run',
                'src/test/isolateEnv.test.ts',
                '-t',
                'tests start without VITE_ settings',
            ],
            {
                encoding: 'utf8',
                env: {
                    ...process.env,
                    CLEFFY_ISOLATE_ENV_CHILD: '1',
                    VITE_TURNSTILE_SITE_KEY: '1x00000000000000000000AA',
                    VITE_STRIPE_TEST_PRICE_PERSONAL_MONTHLY: 'price_hosted',
                },
            },
        );
        expect(run.status, run.stdout + run.stderr).toBe(0);
        expect(run.stdout).toContain('1 passed');
    },
);
