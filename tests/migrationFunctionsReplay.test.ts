import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

/**
 * CI's stack-tests replays every migration from launchfix P1 (20261022100000)
 * on over a database that already has them (.github/workflows/ci.yml, "Re-apply
 * ... every migration from launchfix P1 on"). A bare `create function` fails
 * that replay when the function already exists with the same argument types,
 * and a bare `drop function` fails it when a later migration already dropped
 * that signature. So a replayed migration only creates a function with
 * `or replace`, or right after dropping that same signature `if exists`, and
 * only drops one `if exists`.
 *
 * Resolved from the project root: the jsdom test environment gives import.meta a
 * non-file URL, so fileURLToPath cannot be used here.
 */
const MIGRATIONS_DIR = resolve(process.cwd(), 'supabase/migrations');
const FIRST_REPLAYED = '20261022100000';

const statements = (sql: string): string =>
    sql.replace(/'(?:[^']|'')*'|--[^\n]*/g, (match) => (match.startsWith("'") ? match : ''));

const replayed = (): { name: string; sql: string }[] =>
    readdirSync(MIGRATIONS_DIR)
        .filter((name) => name.endsWith('.sql') && name >= FIRST_REPLAYED)
        .sort()
        .map((name) => ({ name, sql: statements(readFileSync(resolve(MIGRATIONS_DIR, name), 'utf8')) }));

/** The parenthesised list starting at `open`, without the parentheses. */
const argList = (sql: string, open: number): string => {
    let depth = 0;
    for (let i = open; i < sql.length; i++) {
        if (sql[i] === '(') depth++;
        if (sql[i] === ')' && --depth === 0) return sql.slice(open + 1, i);
    }
    throw new Error('unbalanced argument list');
};

/** Argument types only: `p_id uuid, p_x text default null` is `uuid,text`. */
const signature = (args: string, named: boolean): string =>
    args
        .split(',')
        .map((arg) =>
            arg
                .replace(/\s+default\s[\s\S]*$|\s*=[\s\S]*$/i, '')
                .trim()
                .toLowerCase(),
        )
        .filter(Boolean)
        .map((arg) => arg.replace(/^(in|out|inout|variadic)\s+/, ''))
        .map((arg) => (named ? arg.replace(/^[a-z_][a-z0-9_]*\s+/, '') : arg))
        .map((arg) => arg.replace(/\s+/g, ' '))
        .join(',');

const functionStatements = (sql: string, pattern: RegExp, named: boolean) =>
    [...sql.matchAll(pattern)].map(({ 0: whole, 1: fn, index }) => ({
        at: index,
        name: (fn ?? '').toLowerCase(),
        signature: signature(argList(sql, index + whole.length - 1), named),
    }));

describe('functions in replayed migrations', () => {
    it('are dropped only if they exist', () => {
        const bare = replayed().flatMap(({ name, sql }) =>
            [...sql.matchAll(/\bdrop\s+function\s+(?!if\s+exists)([a-z_.]+)/gi)].map((m) => `${name}: ${m[1]}`),
        );
        expect(bare).toEqual([]);
    });

    it('are created with or replace, or after dropping that signature if it exists', () => {
        const unreplayable = replayed().flatMap(({ name, sql }) => {
            const drops = functionStatements(sql, /\bdrop\s+function\s+if\s+exists\s+([a-z_.]+)\s*\(/gi, false);
            return functionStatements(sql, /\bcreate\s+function\s+([a-z_.]+)\s*\(/gi, true)
                .filter(
                    (create) =>
                        !drops.some(
                            (drop) =>
                                drop.at < create.at && drop.name === create.name && drop.signature === create.signature,
                        ),
                )
                .map((create) => `${name}: ${create.name} (${create.signature})`);
        });
        expect(unreplayable).toEqual([]);
    });
});
