// @vitest-environment node
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

const ROOT = process.cwd();
const MIGRATIONS_DIR = resolve(ROOT, 'supabase/migrations');

const stripSqlComments = (sql: string): string =>
    sql.replace(/'(?:[^']|'')*'|--[^\n]*/g, (match) => (match.startsWith("'") ? match : ''));

const migrations = (): { name: string; sql: string }[] =>
    readdirSync(MIGRATIONS_DIR)
        .filter((name) => name.endsWith('.sql') && !/imslp_works_catalog/.test(name))
        .sort()
        .map((name) => ({ name, sql: stripSqlComments(readFileSync(resolve(MIGRATIONS_DIR, name), 'utf8')) }));

const walk = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const path = join(dir, entry.name);
        return entry.isDirectory() ? walk(path) : [path];
    });

describe('Supabase schema, RLS, and sync invariants', () => {
    it('grants explicit table privileges to every role named in an authenticated/anon RLS policy', () => {
        const created = new Map<string, string>();
        const dropped = new Set<string>();
        const rlsRoles = new Map<string, Set<string>>();
        const grantedRoles = new Map<string, Set<string>>();

        for (const { name, sql } of migrations()) {
            for (const match of sql.matchAll(/create\s+table\s+(?:if\s+not\s+exists\s+)?public\.([a-z0-9_]+)/gi)) {
                const table = (match[1] ?? '').toLowerCase();
                if (!created.has(table)) created.set(table, name);
                dropped.delete(table);
            }
            for (const match of sql.matchAll(/drop\s+table\s+(?:if\s+exists\s+)?public\.([a-z0-9_]+)/gi)) {
                dropped.add((match[1] ?? '').toLowerCase());
            }
            for (const match of sql.matchAll(/create\s+policy\s+\S+\s+on\s+public\.([a-z0-9_]+)[\s\S]*?;/gi)) {
                const table = (match[1] ?? '').toLowerCase();
                const toMatch = /\bto\s+([a-z0-9_,\s]+?)(?:\busing\b|\bwith\b|;)/i.exec(match[0]);
                if (!toMatch) continue;
                for (const role of (toMatch[1] ?? '').split(',').map((r) => r.trim().toLowerCase())) {
                    if (role === 'authenticated' || role === 'anon') {
                        const set = rlsRoles.get(table) ?? new Set<string>();
                        set.add(role);
                        rlsRoles.set(table, set);
                    }
                }
            }
            for (const match of sql.matchAll(/grant\s+[^;]*?\s+on\s+(?:table\s+)?([^;]*?)\s+to\s+([^;]+);/gi)) {
                const tables = [...(match[1] ?? '').matchAll(/public\.([a-z0-9_]+)/gi)].map((m) =>
                    (m[1] ?? '').toLowerCase(),
                );
                const roles = (match[2] ?? '').split(',').map((r) => r.trim().toLowerCase());
                for (const table of tables) {
                    const set = grantedRoles.get(table) ?? new Set<string>();
                    for (const role of roles) {
                        if (role === 'authenticated' || role === 'anon' || role === 'service_role') {
                            set.add(role);
                        }
                    }
                    grantedRoles.set(table, set);
                }
            }
        }

        const missing: string[] = [];
        for (const [table, roles] of rlsRoles) {
            if (dropped.has(table)) continue;
            const granted = grantedRoles.get(table) ?? new Set<string>();
            for (const role of roles) {
                if (!granted.has(role)) {
                    missing.push(`${table} missing explicit GRANT to ${role} (created in ${created.get(table)})`);
                }
            }
        }
        expect(missing).toEqual([]);
    });

    it('keeps owner_id = auth.uid() in the latest documents_select policy so INSERT ... RETURNING works', () => {
        const defs: string[] = [];
        for (const { sql } of migrations()) {
            for (const match of sql.matchAll(/create\s+policy\s+"?documents_select"?[\s\S]*?;/gi)) {
                defs.push(match[0]);
            }
        }
        expect(defs.length).toBeGreaterThan(0);
        expect(defs.at(-1)).toMatch(/owner_id\s*=\s*(?:\(\s*select\s+auth\.uid\s*\(\s*\)\s*\)|auth\.uid\s*\(\s*\))/i);
    });

    it('keeps #variable_conflict use_column in the latest redeem_share_link function', () => {
        const defs: string[] = [];
        for (const { sql } of migrations()) {
            for (const match of sql.matchAll(
                /create\s+or\s+replace\s+function\s+public\.redeem_share_link[\s\S]*?\$\$;/gi,
            )) {
                defs.push(match[0]);
            }
        }
        expect(defs.length).toBeGreaterThan(0);
        expect(defs.at(-1)).toMatch(/#variable_conflict\s+use_column/i);
    });

    it('never hard-deletes annotations or writes trigger-owned seq from client code', () => {
        const srcFiles = walk(resolve(ROOT, 'src')).filter(
            (file) => /\.tsx?$/.test(file) && !/\.test\.tsx?$/.test(file),
        );
        const offenders: string[] = [];
        for (const file of srcFiles) {
            const source = readFileSync(file, 'utf8');
            if (/\.from\(\s*['"]annotations['"]\s*\)\s*\.delete\s*\(/.test(source)) {
                offenders.push(`${relative(ROOT, file)} hard-deletes from annotations`);
            }
            // Check inline object literals passed directly to .from('annotations').insert/upsert/update
            for (const match of source.matchAll(
                /\.from\(\s*['"]annotations['"]\s*\)\s*\.(?:insert|upsert|update)\s*\(\s*\{([^}]*)\}/g,
            )) {
                if (/\bseq\s*:/.test(match[1] ?? '')) {
                    offenders.push(`${relative(ROOT, file)} writes trigger-owned seq on annotations`);
                }
            }
        }
        expect(offenders).toEqual([]);
    });

    it('keeps client SCORE_DATA_VERSION compatible with OMR service SCORE_DATA_VERSION', () => {
        const clientVersion = Number(
            /export\s+const\s+SCORE_DATA_VERSION\s*=\s*(\d+)/.exec(
                readFileSync(resolve(ROOT, 'src/types/scoreData.ts'), 'utf8'),
            )?.[1],
        );
        const omrVersion = Number(
            /export\s+const\s+SCORE_DATA_VERSION\s*=\s*(\d+)/.exec(
                readFileSync(resolve(ROOT, 'services/omr-service/src/scoreData.ts'), 'utf8'),
            )?.[1],
        );
        expect(Number.isInteger(clientVersion)).toBe(true);
        expect(Number.isInteger(omrVersion)).toBe(true);
        expect(clientVersion).toBeGreaterThanOrEqual(omrVersion);
    });

    it('requires explicit WITH CHECK on every FOR UPDATE RLS policy in migrations from launchfix P1 onward', () => {
        const offenders: string[] = [];
        for (const { name, sql } of migrations()) {
            if (name < '20261022000000') continue;
            for (const match of sql.matchAll(/create\s+policy\s+(\S+)\s+on\s+[^;]*?\bfor\s+update\b[\s\S]*?;/gi)) {
                if (!/\bwith\s+check\b/i.test(match[0])) {
                    offenders.push(`${name}: UPDATE policy ${match[1]} omits WITH CHECK`);
                }
            }
        }
        expect(offenders).toEqual([]);
    });

    it('requires IF NOT EXISTS on CREATE TABLE and CREATE INDEX in migrations from launchfix P1 onward', () => {
        const offenders: string[] = [];
        for (const { name, sql } of migrations()) {
            if (name < '20261022000000') continue;
            for (const match of sql.matchAll(/create\s+table\s+(?!if\s+not\s+exists\b)(\S+)/gi)) {
                offenders.push(`${name}: CREATE TABLE ${match[1]} lacks IF NOT EXISTS`);
            }
            for (const match of sql.matchAll(
                /create\s+(?:unique\s+)?index\s+(?!concurrently\s+)(?!if\s+not\s+exists\b)(\S+)/gi,
            )) {
                offenders.push(`${name}: CREATE INDEX ${match[1]} lacks IF NOT EXISTS`);
            }
        }
        expect(offenders).toEqual([]);
    });
});
