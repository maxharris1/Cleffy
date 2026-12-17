import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, expectTypeOf, it } from 'vitest';

import type {
    AccessGrantSummary as ClientAccessGrantSummary,
    EntitlementSource as ClientEntitlementSource,
    Entitlements as ClientEntitlements,
} from '@/types/database';
import type {
    AccessGrantSummary as SharedAccessGrantSummary,
    EntitlementSource as SharedEntitlementSource,
    Entitlements as SharedEntitlements,
} from '../../supabase/functions/_shared/entitlements';

const MIGRATIONS_DIR = resolve(process.cwd(), 'supabase/migrations');
const DATABASE_TYPES = resolve(process.cwd(), 'src/types/database.ts');
const SHARED_ENTITLEMENTS = resolve(process.cwd(), 'supabase/functions/_shared/entitlements.ts');

const latestDefining = (fn: string): string => {
    const pattern = new RegExp(`function\\s+public\\.${fn}\\s*\\(`, 'i');
    const names = readdirSync(MIGRATIONS_DIR)
        .filter((name) => name.endsWith('.sql'))
        .sort()
        .reverse();
    for (const name of names) {
        const sql = readFileSync(resolve(MIGRATIONS_DIR, name), 'utf8');
        if (pattern.test(sql)) {
            return sql;
        }
    }
    throw new Error(`no migration defines public.${fn}()`);
};

const functionBodyOf = (sql: string, fn: string): string => {
    const start = sql.search(new RegExp(`create\\s+or\\s+replace\\s+function\\s+public\\.${fn}\\s*\\(`, 'i'));
    if (start < 0) {
        throw new Error(`no create or replace function for public.${fn}()`);
    }
    const delim = /as\s+(\$[a-zA-Z0-9_]*\$)/i.exec(sql.slice(start));
    if (!delim?.[1]) {
        throw new Error(`no dollar-quoted body for public.${fn}()`);
    }
    const tag = delim[1];
    const bodyStart = start + delim.index + delim[0].length;
    const bodyEnd = sql.indexOf(tag, bodyStart);
    if (bodyEnd < 0) {
        throw new Error(`unterminated body for public.${fn}()`);
    }
    return sql.slice(bodyStart, bodyEnd);
};

const stripSqlComments = (sql: string): string => {
    let out = '';
    let i = 0;
    let inString = false;
    while (i < sql.length) {
        const ch = sql[i] ?? '';
        const next = sql[i + 1] ?? '';
        if (inString) {
            out += ch;
            if (ch === "'" && next === "'") {
                out += next;
                i += 2;
                continue;
            }
            if (ch === "'") {
                inString = false;
            }
            i += 1;
            continue;
        }
        if (ch === "'") {
            inString = true;
            out += ch;
            i += 1;
        } else if (ch === '-' && next === '-') {
            while (i < sql.length && sql[i] !== '\n') {
                i += 1;
            }
        } else if (ch === '/' && next === '*') {
            i += 2;
            while (i < sql.length && !(sql[i] === '*' && sql[i + 1] === '/')) {
                i += 1;
            }
            i += 2;
        } else {
            out += ch;
            i += 1;
        }
    }
    return out;
};

const splitTopLevelArgs = (argList: string): string[] => {
    const args: string[] = [];
    let depth = 0;
    let inString = false;
    let current = '';

    for (let i = 0; i < argList.length; i += 1) {
        const ch = argList[i] ?? '';
        const next = argList[i + 1] ?? '';
        if (inString) {
            current += ch;
            if (ch === "'" && next === "'") {
                current += next;
                i += 1;
            } else if (ch === "'") {
                inString = false;
            }
            continue;
        }
        if (ch === "'") {
            inString = true;
            current += ch;
        } else if (ch === '(') {
            depth += 1;
            current += ch;
        } else if (ch === ')') {
            depth -= 1;
            current += ch;
        } else if (ch === ',' && depth === 0) {
            args.push(current.trim());
            current = '';
        } else {
            current += ch;
        }
    }

    const tail = current.trim();
    if (tail !== '') {
        args.push(tail);
    }
    return args;
};

const trialKeysOf = (sql: string): Set<string> => {
    const body = stripSqlComments(functionBodyOf(sql, 'entitlements_with_trial'));
    const match = /\bjsonb_build_object\s*\(/i.exec(body);
    if (!match) {
        throw new Error('entitlements_with_trial does not call jsonb_build_object()');
    }

    const openIndex = match.index + match[0].length;
    let depth = 1;
    let inString = false;
    let closeIndex = -1;

    for (let i = openIndex; i < body.length; i += 1) {
        const ch = body[i] ?? '';
        const next = body[i + 1] ?? '';
        if (inString) {
            if (ch === "'" && next === "'") {
                i += 1;
            } else if (ch === "'") {
                inString = false;
            }
            continue;
        }
        if (ch === "'") {
            inString = true;
        } else if (ch === '(') {
            depth += 1;
        } else if (ch === ')') {
            depth -= 1;
            if (depth === 0) {
                closeIndex = i;
                break;
            }
        }
    }

    if (closeIndex < 0) {
        throw new Error('unterminated jsonb_build_object() call in entitlements_with_trial');
    }

    const args = splitTopLevelArgs(body.slice(openIndex, closeIndex));
    if (args.length === 0 || args.length % 2 !== 0) {
        throw new Error(`jsonb_build_object() expected an even, non-empty argument list, got ${args.length}`);
    }

    const keys = new Set<string>();
    for (let i = 0; i < args.length; i += 2) {
        const rawKey = args[i] ?? '';
        const literal = /^'([a-z_][a-z0-9_]*)'$/i.exec(rawKey);
        if (!literal?.[1]) {
            throw new Error(`expected string literal key at jsonb_build_object() arg ${i}, got: ${rawKey}`);
        }
        keys.add(literal[1]);
    }
    return keys;
};

const fieldsOf = (typeName: string, source: string, label: string): Set<string> => {
    const declared = new RegExp(
        `export\\s+(?:type\\s+${typeName}\\s*=|interface\\s+${typeName})\\s*\\{\\n([\\s\\S]*?)\\n\\};?`,
    ).exec(source);
    if (!declared?.[1]) {
        throw new Error(`no exported object type or interface ${typeName} in ${label}`);
    }

    const body = declared[1].replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
    return new Set([...body.matchAll(/^\s*(\w+)\??\s*:/gm)].map(([, field]) => field ?? ''));
};

describe('trialKeysOf and fieldsOf parsers', () => {
    it('extracts top-level keys from jsonb_build_object ignoring nested parens, quotes, and comments', () => {
        const sample = `
            create or replace function public.entitlements_with_trial (p_ent jsonb) returns jsonb language sql as $$
                select p_ent || jsonb_build_object(
                    -- comment with 'fake', and (parens)
                    'trial_eligible',
                    coalesce((p_ent ->> 'tier') <> 'student', false),
                    /* block comment with 'other', */
                    'trial_end',
                    case when p_ent ->> 'status' = 'trialing' then coalesce(p_ent -> 'current_period_end', 'null'::jsonb) else 'null'::jsonb end
                );
            $$;
        `;
        expect(trialKeysOf(sample)).toEqual(new Set(['trial_eligible', 'trial_end']));
    });

    it('throws when jsonb_build_object is missing or has a non-literal key', () => {
        const noCall = `
            create or replace function public.entitlements_with_trial (p_ent jsonb) returns jsonb language sql as $$
                select p_ent;
            $$;
        `;
        expect(() => trialKeysOf(noCall)).toThrow(/jsonb_build_object/);

        const dynamicKey = `
            create or replace function public.entitlements_with_trial (p_ent jsonb) returns jsonb language sql as $$
                select p_ent || jsonb_build_object(v_key, true);
            $$;
        `;
        expect(() => trialKeysOf(dynamicKey)).toThrow(/string literal key/);
    });

    it('reads optional and required fields from both exported type aliases and interfaces', () => {
        const typeSource = `export type Sample = {\n    id: string;\n    /** doc */\n    trial_eligible?: boolean;\n};`;
        const ifaceSource = `export interface Sample {\n    id: string;\n    // doc\n    trial_end?: string | null;\n}`;
        expect(fieldsOf('Sample', typeSource, 'type')).toEqual(new Set(['id', 'trial_eligible']));
        expect(fieldsOf('Sample', ifaceSource, 'iface')).toEqual(new Set(['id', 'trial_end']));
    });
});

describe('entitlements_with_trial keys stay in sync with TypeScript Entitlements', () => {
    const sqlKeys = trialKeysOf(latestDefining('entitlements_with_trial'));
    const clientFields = fieldsOf('Entitlements', readFileSync(DATABASE_TYPES, 'utf8'), 'src/types/database.ts');
    const sharedFields = fieldsOf(
        'Entitlements',
        readFileSync(SHARED_ENTITLEMENTS, 'utf8'),
        'supabase/functions/_shared/entitlements.ts',
    );

    it('extracts access_grant, trial_eligible, trial_end and trial_recorded from entitlements_with_trial', () => {
        expect(sqlKeys.size).toBeGreaterThan(0);
        expect([...sqlKeys].sort()).toEqual(['access_grant', 'trial_eligible', 'trial_end', 'trial_recorded']);
    });

    it('declares every entitlements_with_trial key on src/types/database.ts Entitlements', () => {
        for (const key of sqlKeys) {
            expect(clientFields.has(key), `src/types/database.ts Entitlements is missing ${key}`).toBe(true);
        }
    });

    it('declares every entitlements_with_trial key on supabase/functions/_shared/entitlements.ts Entitlements', () => {
        for (const key of sqlKeys) {
            expect(
                sharedFields.has(key),
                `supabase/functions/_shared/entitlements.ts Entitlements is missing ${key}`,
            ).toBe(true);
        }
    });

    it('types access_grant, trial_eligible, trial_end and EntitlementSource identically on client and shared Entitlements', () => {
        expectTypeOf<ClientEntitlements['trial_eligible']>().toEqualTypeOf<boolean | undefined>();
        expectTypeOf<ClientEntitlements['trial_end']>().toEqualTypeOf<string | null | undefined>();
        expectTypeOf<ClientEntitlements['access_grant']>().toEqualTypeOf<ClientAccessGrantSummary | null | undefined>();
        expectTypeOf<SharedEntitlements['trial_eligible']>().toEqualTypeOf<boolean | undefined>();
        expectTypeOf<SharedEntitlements['trial_end']>().toEqualTypeOf<string | null | undefined>();
        expectTypeOf<SharedEntitlements['access_grant']>().toEqualTypeOf<SharedAccessGrantSummary | null | undefined>();
        expectTypeOf<ClientAccessGrantSummary>().toEqualTypeOf<SharedAccessGrantSummary>();
        expectTypeOf<ClientEntitlementSource>().toEqualTypeOf<SharedEntitlementSource>();
        expectTypeOf<'grant'>().toExtend<ClientEntitlementSource>();
        expectTypeOf<'grant'>().toExtend<SharedEntitlementSource>();
    });
});
