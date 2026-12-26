import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

const deploy = readFileSync('DEPLOY.md', 'utf8');

const between = (text: string, start: string, end: string): string => {
    const at = text.indexOf(start);
    if (at < 0) return '';
    const rest = text.slice(at);
    const stop = rest.indexOf(end, start.length);
    return stop < 0 ? rest : rest.slice(0, stop);
};

const sqlFences = (text: string): string[] =>
    [...text.matchAll(/```sql\n([\s\S]*?)```/g)].flatMap((match) => (match[1] === undefined ? [] : [match[1]]));

const section = between(deploy, '## Admin activity alerts', '\n## Migration history');
const rollback = between(section, '**Rollback.**', '\n## ');

const configUpsert = sqlFences(section).find((fence) => fence.includes('insert into public.admin_alert_config')) ?? '';

/** The row `insert … on conflict (id) do update set …` leaves when a row already exists. */
const applyUpsert = (sql: string, existing: Record<string, string>): Record<string, string> => {
    const shape = /\(([^)]*)\)\s*values\s*\((.*)\)\s*on conflict \(id\) do update set([\s\S]*?);/.exec(
        sql.replace(/\s+/g, ' '),
    );
    if (!shape) throw new Error('config upsert not found');
    const columns = shape[1]!.split(',').map((c) => c.trim());
    const values = shape[2]!.split(',').map((v) => v.trim());
    if (columns.length !== values.length) throw new Error('column and value counts differ');
    const inserted = Object.fromEntries(columns.map((c, i) => [c, values[i]!]));
    const next = { ...existing };
    for (const assignment of shape[3]!.split(',')) {
        const set = /^(\w+) = excluded\.(\w+)$/.exec(assignment.trim());
        if (!set) throw new Error(`unexpected assignment: ${assignment}`);
        next[set[1]!] = inserted[set[2]!]!;
    }
    return next;
};

describe('DEPLOY.md admin alerts', () => {
    it('re-running the config insert leaves alerts disabled until the explicit enable step', () => {
        const enabled = {
            id: 'true',
            enabled: 'true',
            recipient_email: "'old@example.test'",
            excluded_emails: "'{}'",
            excluded_user_ids: "'{}'",
            hourly_cap: '6',
        };
        const after = applyUpsert(configUpsert, enabled);
        expect(after.enabled).toBe('false');
        expect(after.recipient_email).toBe("'<recipient address>'");
    });

    it('does not claim that disabling drops every queued alert', () => {
        expect(section).not.toMatch(/alerts\s+already\s+queued\s+are\s+dropped/);
        expect(section).toMatch(/claim/);
    });

    it('rollback keeps the worker reachable until no pending alert remains, then removes the Vault pair', () => {
        const disable = rollback.indexOf('set enabled = false');
        const pendingCheck = sqlFences(rollback).find(
            (fence) => fence.includes('public.admin_activity_alerts') && fence.includes("status = 'pending'"),
        );
        expect(disable).toBeGreaterThanOrEqual(0);
        expect(pendingCheck).toBeDefined();
        const checkAt = rollback.indexOf(pendingCheck!);
        const vaultAt = rollback.indexOf('Vault pair', checkAt);
        expect(checkAt).toBeGreaterThan(disable);
        expect(vaultAt).toBeGreaterThan(checkAt);
    });
});
