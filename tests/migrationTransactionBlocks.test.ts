import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

const MIGRATIONS_DIR = resolve(process.cwd(), 'supabase/migrations');

/**
 * `supabase db reset` and `supabase start` run each migration statement on its
 * own, outside a transaction block, so Postgres refuses any top-level statement
 * that only works inside one (SQLSTATE 25P01) and the whole stack fails to
 * boot. Inside a function or `do` body the statement runs in that statement's
 * transaction and is fine.
 */
const NEEDS_TRANSACTION = /^(lock\b|savepoint\b|release\b|rollback\s+to\b|set\s+transaction\b)/i;

const topLevelStatements = (sql: string): string[] =>
    sql
        .replace(/\$([A-Za-z_]*)\$[\s\S]*?\$\1\$|'(?:[^']|'')*'|--[^\n]*/g, (match) =>
            match.startsWith('--') ? '' : "''",
        )
        .split(';')
        .map((statement) => statement.trim())
        .filter(Boolean);

describe('migrations', () => {
    it('never run a transaction-only statement at the top level', () => {
        const offenders = readdirSync(MIGRATIONS_DIR)
            .filter((name) => name.endsWith('.sql'))
            .sort()
            .flatMap((name) =>
                topLevelStatements(readFileSync(resolve(MIGRATIONS_DIR, name), 'utf8'))
                    .filter((statement) => NEEDS_TRANSACTION.test(statement))
                    .map((statement) => `${name}: ${statement.split('\n')[0]}`),
            );

        expect(offenders).toEqual([]);
    });
});
