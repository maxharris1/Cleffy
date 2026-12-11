import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

const SCRIPT = join(process.cwd(), 'scripts/qa/cloud-setup.sh');

const STUBS: Record<string, string> = {
    stripe: 'printf "stripe version %s\\n" "$FAKE_STRIPE_VERSION"',
    supabase: 'printf "%s\\n" "$FAKE_CLI_VERSION"',
    deno: 'printf "%b" "$FAKE_CLI_VERSION"',
    uname: 'case "$1" in -s) echo Linux ;; -m) echo x86_64 ;; esac',
    curl: 'printf "%s\\n" "$*" >>"$STUB_LOG/curl"; exit 1',
    npm: 'printf "%s\\n" "$*" >>"$STUB_LOG/npm"',
};

const run = (command: string, env: Record<string, string>) => {
    const dir = mkdtempSync(join(tmpdir(), 'cloud-setup-'));
    try {
        const bin = join(dir, 'bin');
        mkdirSync(bin);
        for (const [name, body] of Object.entries(STUBS)) {
            writeFileSync(join(bin, name), `#!/usr/bin/env bash\n${body}\n`);
            chmodSync(join(bin, name), 0o755);
        }
        const result = spawnSync('bash', ['-c', `source "$1"; ${command}`, '_', SCRIPT], {
            encoding: 'utf8',
            env: { ...process.env, ...env, PATH: `${bin}:${process.env.PATH}`, HOME: dir, STUB_LOG: dir },
        });
        const log = (name: string) => {
            try {
                return readFileSync(join(dir, name), 'utf8');
            } catch {
                return '';
            }
        };
        return { ...result, curl: log('curl'), npm: log('npm') };
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
};

describe('cloud-setup.sh pinned CLI version check', () => {
    it.each(['2.1.56.0', '1.56.0-rc1', '1.56.0.1', '1a56b0'])(
        'downloads stripe 1.56.0 when stripe --version prints %s',
        (fake) => {
            const result = run('install_stripe', { FAKE_STRIPE_VERSION: fake });
            expect(result.stdout).not.toContain('already installed');
            expect(result.curl).toContain('/releases/download/v1.56.0/stripe_1.56.0_linux_x86_64.tar.gz');
        },
    );

    it('keeps stripe 1.56.0 when stripe --version prints exactly 1.56.0', () => {
        const result = run('install_stripe', { FAKE_STRIPE_VERSION: '1.56.0' });
        expect(result.status, result.stderr).toBe(0);
        expect(result.stdout).toContain('stripe 1.56.0 already installed');
        expect(result.curl).toBe('');
    });

    it.each(['13.2.0', '3.2.0-beta'])('reinstalls supabase 3.2.0 when supabase --version prints %s', (fake) => {
        const result = run('install_cli supabase 3.2.0', { FAKE_CLI_VERSION: fake });
        expect(result.stdout).not.toContain('already installed');
        expect(result.npm).toContain('i -g supabase@3.2.0');
    });

    it('keeps supabase 3.2.0 when supabase --version prints exactly 3.2.0', () => {
        const result = run('install_cli supabase 3.2.0', { FAKE_CLI_VERSION: '3.2.0' });
        expect(result.stdout).toContain('supabase 3.2.0 already installed');
        expect(result.npm).toBe('');
    });

    it('finds the deno version in its multi-line --version output', () => {
        const result = run('install_cli deno 2.7.14', {
            FAKE_CLI_VERSION:
                'deno 2.7.14 (stable, release, x86_64-unknown-linux-gnu)\\nv8 14.0.365.4-rusty\\ntypescript 5.9.2\\n',
        });
        expect(result.stdout).toContain('deno 2.7.14 already installed');
        expect(result.npm).toBe('');
    });
});
