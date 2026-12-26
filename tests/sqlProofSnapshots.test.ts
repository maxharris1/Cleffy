import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

const MIGRATIONS_DIR = resolve(process.cwd(), 'supabase/migrations');
const SQL_PROOFS_DIRS = ['tests/sql', 'supabase/sql-tests'] as const;
const SQL_PROOFS_DIR = resolve(process.cwd(), 'tests/sql');

/**
 * Catalog and information_schema identifier columns have type `name` (or
 * `sql_identifier`, a domain over `name`). PostgreSQL has no `name[] = text[]`
 * operator, so `array_agg(policyname ...)` compared to `array[...]` fails with
 * SQLSTATE 42883 unless cast to `text` (or `text[]`).
 */
const CATALOG_NAME_COLUMNS = [
    'policyname',
    'polname',
    'tgname',
    'proname',
    'relname',
    'nspname',
    'attname',
    'conname',
    'rolname',
    'typname',
    'enumlabel',
    'schemaname',
    'tablename',
    'indexname',
    'viewname',
    'matviewname',
    'column_name',
    'table_name',
    'table_schema',
    'constraint_name',
    'trigger_name',
    'routine_name',
    'grantee',
] as const;

const UNCAST_CATALOG_ARRAY_AGG_RE = new RegExp(
    `\\barray_agg\\s*\\(\\s*(?:distinct\\s+)?(?:[a-z_][a-z0-9_]*\\.)?(?:${CATALOG_NAME_COLUMNS.join('|')})\\s*(?:order\\s+by\\b[^)]*)?\\)(?!\\s*::\\s*text\\[\\])`,
    'gi',
);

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

    it('casts catalog name columns to text before array_agg (avoids name[] = text[] 42883)', () => {
        const offenders: string[] = [];

        for (const relDir of SQL_PROOFS_DIRS) {
            const absDir = resolve(process.cwd(), relDir);
            for (const file of readdirSync(absDir)
                .filter((name) => name.endsWith('.sql'))
                .sort()) {
                const body = stripLiteralsAndComments(readFileSync(resolve(absDir, file), 'utf8'));
                for (const match of body.matchAll(UNCAST_CATALOG_ARRAY_AGG_RE)) {
                    offenders.push(`${relDir}/${file}: ${match[0]}`);
                }
            }
        }

        expect(offenders).toEqual([]);
    });
});
