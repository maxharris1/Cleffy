import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

const MIGRATIONS_DIR = resolve(process.cwd(), 'supabase/migrations');
const SQL_PROOFS_DIR = resolve(process.cwd(), 'tests/sql');

/**
 * Postgres evaluates a volatile function in a WHERE filter once per scanned row,
 * and every scan in a single SQL statement reads the snapshot from before that
 * statement's volatile calls ran. Calling an inserting RPC in a WHERE filter or
 * reading its target table in the same `pg_temp.chk` query either re-executes
 * the insert per row or misses the newly inserted row under MVCC.
 */
const INSERT_TARGET_PAIRS: readonly { fn: string; table: string }[] = [
    { fn: 'create_access_grant', table: 'access_grants' },
    { fn: 'accept_access_grant', table: 'access_grants' },
    { fn: 'enqueue_billing_mail', table: 'billing_mail_outbox' },
    { fn: 'schedule_billing_mail', table: 'billing_mail_outbox' },
];

const stripLiteralsAndComments = (sql: string): string =>
    sql.replace(/'(?:[^']|'')*'|--[^\n]*/g, (match) => (match.startsWith('--') ? '' : "''"));

const mutatingPublicFunctions = (): Set<string> => {
    const names = new Set<string>();
    const fnRe =
        /create\s+(?:or\s+replace\s+)?function\s+public\.([a-z0-9_]+)\s*\([^)]*\)[\s\S]*?as\s+(\$[a-z0-9_]*\$)([\s\S]*?)\2/gi;
    for (const file of readdirSync(MIGRATIONS_DIR)
        .filter((name) => name.endsWith('.sql'))
        .sort()) {
        const sql = readFileSync(resolve(MIGRATIONS_DIR, file), 'utf8');
        for (const [, rawName = '', , rawBody = ''] of sql.matchAll(fnRe)) {
            if (/\b(?:insert\s+into|update|delete\s+from)\s+public\./i.test(rawBody)) {
                names.add(rawName.toLowerCase());
            }
        }
    }
    return names;
};

const proofChecks = (): { file: string; name: string; body: string }[] => {
    const checks: { file: string; name: string; body: string }[] = [];
    const checkRe = /pg_temp\.chk\(\s*'([^']+)'\s*,\s*\$q\$([\s\S]*?)\$q\$\s*\)/g;
    for (const file of readdirSync(SQL_PROOFS_DIR)
        .filter((name) => name.endsWith('.sql'))
        .sort()) {
        const sql = readFileSync(resolve(SQL_PROOFS_DIR, file), 'utf8');
        for (const [, name = '', rawBody = ''] of sql.matchAll(checkRe)) {
            checks.push({
                file,
                name,
                body: stripLiteralsAndComments(rawBody),
            });
        }
    }
    return checks;
};

describe('SQL proof snapshot safety', () => {
    it('never calls a volatile mutating public RPC inside a WHERE clause of a check query', () => {
        const mutators = mutatingPublicFunctions();
        const offenders: string[] = [];

        for (const { file, name, body } of proofChecks()) {
            for (const [, rawFn = ''] of body.matchAll(/\bwhere\b[^;)]*\bpublic\.([a-z0-9_]+)\s*\(/gi)) {
                const fn = rawFn.toLowerCase();
                if (mutators.has(fn)) {
                    offenders.push(`${file} (${name}): WHERE calls public.${fn}()`);
                }
            }
        }

        expect(offenders).toEqual([]);
    });

    it('separates grant/outbox insert RPCs from reads of the mutated table', () => {
        const offenders: string[] = [];

        for (const { file, name, body } of proofChecks()) {
            for (const { fn, table } of INSERT_TARGET_PAIRS) {
                const callsFn = new RegExp(`\\b${fn}\\s*\\(`, 'i').test(body);
                const readsTable = new RegExp(`\\b(?:from|join)\\s+(?:public\\.)?${table}\\b`, 'i').test(body);
                if (callsFn && readsTable) {
                    offenders.push(`${file} (${name}): calls ${fn}() and scans ${table} in one statement`);
                }
            }
        }

        expect(offenders).toEqual([]);
    });
});
