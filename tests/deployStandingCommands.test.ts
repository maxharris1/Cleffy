import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

const deploy = readFileSync('DEPLOY.md', 'utf8');

const between = (text: string, start: string, end: string): string => {
    const at = text.indexOf(start);
    if (at < 0) return '';
    const rest = text.slice(at);
    const stop = rest.indexOf(end, start.length);
    return stop < 0 ? rest : rest.slice(0, stop);
};

const fences = (text: string): string[] =>
    [...text.matchAll(/```bash\n([\s\S]*?)```/g)].flatMap((match) => (match[1] === undefined ? [] : [match[1]]));

const runBash = (script: string, cwd: string) => spawnSync('bash', ['-c', script], { cwd, encoding: 'utf8' });

const withFixture = (files: Record<string, string>, script: string) => {
    const cwd = mkdtempSync(join(tmpdir(), 'deploy-standing-'));
    try {
        for (const [name, body] of Object.entries(files)) writeFileSync(join(cwd, name), body);
        return runBash(script, cwd);
    } finally {
        rmSync(cwd, { recursive: true, force: true });
    }
};

const oneRowDump = 'COPY "public"."documents" (id) FROM stdin;\nrow\n\\.\n';
const oneObjectList = 'bucket_id,name,owner,bytes,created_at\nscores,a.pdf,u,10,2026-01-01\n';
const oneBucketCount = 'scores 1\n';

const pitr = between(deploy, '## PITR\n', '\n## STRIPE_MODES');
const pitrCheck = fences(pitr)
    .find((fence) => fence.includes('data-counts.txt'))
    ?.replaceAll('prod-<date>', 'prod-fixture');

const pitCheckScript = (): string => {
    if (!pitrCheck) throw new Error('PITR check script missing');
    return pitrCheck;
};

const runPitrCheck = (files: Record<string, string>) =>
    withFixture(
        files,
        `(
${pitCheckScript()}
)
status=$?
if [ -e prod-fixture.sha256 ]; then echo checksum-present >&2; fi
exit $status
`,
    );

const stripeModes = between(deploy, '## STRIPE_MODES\n', '\n## Release checklist');
const reset = between(deploy, '### Resetting a remote database', '\n### Why `core_table_grants` exists');
const retention = between(deploy, '## Retention jobs\n', '\n## ');
const moderators = between(deploy, '## Content moderators\n', '\n## ');
const district = between(deploy, '## Before scheduling `retention-district`', '\n## ');
const accountDeletion = between(deploy, '### Account deletion — `delete-account`', '\n### Error monitoring');
const functionalChecks = between(deploy, '### Production build and functional checks', '\n### Score streaming');
const edgeSecrets = between(deploy, '## 2. Edge Function secrets\n', '\n## 3. Vercel project');
const productionSet = fences(edgeSecrets).find(
    (fence) => fence.includes('STRIPE_SECRET_KEY_LIVE') && fence.includes('jibgwgosihadbjgxdsfe'),
);
const priceCheck = fences(edgeSecrets).find((fence) => fence.includes('no price overrides'));

describe('standing sections keep the reusable operator commands', () => {
    it('puts the live-only deployment_config upsert in STRIPE_MODES and requires it after a re-apply', () => {
        expect(stripeModes).toContain('insert into public.deployment_config');
        expect(stripeModes).toContain("array['live']");
        expect(stripeModes).toMatch(/after any re-apply/);
        expect(stripeModes).toContain('{live,test}');
        expect(reset).toContain('deployment_config');
        expect(reset).toContain('{live,test}');
    });

    it('puts moderator provisioning in the content moderators section', () => {
        expect(moderators).toContain('insert into public.content_moderators');
        expect(moderators).toContain('/admin/reports');
    });

    it('puts the storage privilege preflight on the remote reset', () => {
        expect(reset).toContain("has_table_privilege('postgres', 'storage.objects', 'TRIGGER')");
        expect(reset).toContain("has_table_privilege('postgres', 'storage.objects', 'UPDATE')");
        expect(reset).toMatch(/both must be `t`/i);
    });

    it('puts the retention dry-run, including the 12-month archived-student count, with the retention jobs', () => {
        expect(retention).toContain("archived_at < now() - interval '12 months'");
        for (const job of [
            'retention-archived-students',
            'retention-stale-guests',
            'retention-rate-limits',
            'retention-support-messages',
            'retention-compact-tombstones',
            'retention-content-strikes',
        ]) {
            expect(retention, job).toContain(job);
        }
    });

    it('keeps the negative guest email authorization check and unchanged account state in the functional smoke', () => {
        const guestSmoke = between(functionalChecks, '- Join as a guest,', '\n- ');
        expect(guestSmoke).toContain("supabase.auth.updateUser({ email: '<another throwaway>' })");
        const prose = guestSmoke.replace(/\s+/g, ' ');
        expect(prose).toContain('On dev, for a fresh throwaway guest');
        expect(prose).toContain('server rejects an email update without a verified code');
        expect(prose).toContain('From the console, call');
        expect(prose).toContain('use only a new throwaway address you own');
        expect(prose).toContain('HTTP `500`');
        expect(prose).toContain('still anonymous and has no email');
    });
});

describe('PITR backup check refuses an incomplete dump', () => {
    it('collects the snapshot tables, including the two that no migration rebuilds, and per-bucket object counts', () => {
        for (const table of [
            'auth.users',
            'auth.identities',
            'public.documents',
            'public.annotations',
            'public.support_messages',
            'public.pd_pdf_store',
            'public.playalong_corpus_seed',
            'storage.objects',
        ]) {
            expect(pitr, table).toContain(`count(*) from ${table}`);
        }
        expect(pitr).toContain('from storage.objects group by 1');
        expect(pitrCheck).toBeTruthy();
    });

    it('exits non-zero when a COPY count is below the source count, and writes no checksum', () => {
        const result = runPitrCheck({
            'prod-fixture-data.sql': oneRowDump,
            'prod-fixture-source-counts.txt': '"public"."documents" 2\n',
            'prod-fixture-source-buckets.txt': oneBucketCount,
            'prod-fixture-objects.csv': oneObjectList,
        });
        expect(result.status).not.toBe(0);
        expect(`${result.stderr}`).toMatch(/incomplete backup/);
        expect(`${result.stderr}`).not.toContain('checksum-present');
    });

    it('exits non-zero when the source counts were never collected', () => {
        const result = runPitrCheck({
            'prod-fixture-data.sql': oneRowDump,
            'prod-fixture-source-buckets.txt': oneBucketCount,
            'prod-fixture-objects.csv': oneObjectList,
        });
        expect(result.status).not.toBe(0);
        expect(`${result.stderr}`).toMatch(/incomplete backup: missing source counts/);
        expect(`${result.stderr}`).not.toContain('checksum-present');
    });

    it('exits non-zero when the object list is short of the source per-bucket counts', () => {
        const result = runPitrCheck({
            'prod-fixture-data.sql': oneRowDump,
            'prod-fixture-source-counts.txt': '"public"."documents" 1\n',
            'prod-fixture-source-buckets.txt': 'scores 2\n',
            'prod-fixture-objects.csv': oneObjectList,
        });
        expect(result.status).not.toBe(0);
        expect(`${result.stderr}`).toMatch(/incomplete backup/);
        expect(`${result.stderr}`).not.toContain('checksum-present');
    });

    it('exits 0 and writes a checksum when the dump and the object list match the source counts', () => {
        const result = runPitrCheck({
            'prod-fixture-data.sql': oneRowDump,
            'prod-fixture-source-counts.txt': '"public"."documents" 1\n',
            'prod-fixture-source-buckets.txt': oneBucketCount,
            'prod-fixture-objects.csv': oneObjectList,
        });
        expect(result.status).toBe(0);
        expect(`${result.stderr}`).toContain('checksum-present');
        expect(`${result.stderr}`).not.toMatch(/incomplete backup/);
    });
});

describe('production Edge secrets stay fail-closed', () => {
    it('does not set the sandbox pair on production, and unsets it so a wrong STRIPE_MODES fails closed', () => {
        expect(productionSet).toBeTruthy();
        expect(productionSet ?? '').not.toMatch(/^\s*STRIPE_SECRET_KEY=/m);
        expect(productionSet ?? '').not.toMatch(/^\s*STRIPE_WEBHOOK_SECRET=/m);
        expect(productionSet ?? '').not.toContain('sk_test_');
        expect(edgeSecrets).toContain('supabase secrets unset --project-ref jibgwgosihadbjgxdsfe');
        expect(edgeSecrets).toContain('STRIPE_SECRET_KEY_TEST');
        expect(edgeSecrets).toContain('STRIPE_WEBHOOK_SECRET_TEST');
        expect(edgeSecrets).toMatch(/fails closed\s+instead of serving the sandbox/);
        expect(edgeSecrets).not.toContain('serves localhost');
        expect(deploy).not.toContain('are set on production');
    });

    it('treats a failed secrets list as a failure, not as an empty price list', () => {
        expect(priceCheck, 'price override check').toBeTruthy();
        const result = runBash(`supabase() { echo "listing failed" >&2; return 1; }\n${priceCheck}`, process.cwd());
        expect(result.status).not.toBe(0);
        expect(`${result.stdout}`).not.toContain('no price overrides');
    });

    it('prints a price override instead of the empty-list line when the list shows one', () => {
        const result = runBash(
            `supabase() { printf '%s\\n' 'STRIPE_PRICE_FOO'; return 0; }\n${priceCheck}`,
            process.cwd(),
        );
        expect(result.status).toBe(0);
        expect(`${result.stdout}`).toContain('STRIPE_PRICE_FOO');
        expect(`${result.stdout}`).not.toContain('no price overrides');
    });

    it('still reports an empty price list when the list succeeds and has no overrides', () => {
        const result = runBash(`supabase() { return 0; }\n${priceCheck}`, process.cwd());
        expect(result.status).toBe(0);
        expect(`${result.stdout}`).toContain('no price overrides');
    });
});

describe('content_strike_pepper is required apart from district retention', () => {
    it('keeps the pepper procedure on account deletion, not only on the district schedule', () => {
        expect(accountDeletion).toContain(
            "vault.create_secret(encode(extensions.gen_random_bytes(32), 'hex'), 'content_strike_pepper'",
        );
        expect(accountDeletion).toContain('pepper_ok');
        expect(accountDeletion).toMatch(/whether or not\s+`retention-district`\s+is scheduled/);
        expect(district).not.toContain("'content_strike_pepper'");
    });
});
