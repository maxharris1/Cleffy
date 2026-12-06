import { readdirSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

const deploy = readFileSync('DEPLOY.md', 'utf8');

const between = (text: string, start: string, end: string): string => {
    const at = text.indexOf(start);
    if (at < 0) return '';
    const rest = text.slice(at);
    const stop = rest.indexOf(end, start.length);
    return stop < 0 ? rest : rest.slice(0, stop);
};

const flat = (text: string): string => text.replace(/\s+/g, ' ').trim();

const splitTopLevel = (text: string, separator: string): string[] => {
    const parts: string[] = [];
    let depth = 0;
    let start = 0;
    const lower = text.toLowerCase();
    const needle = separator.toLowerCase();
    for (let i = 0; i < text.length; i += 1) {
        const ch = text[i];
        if (ch === '(') depth += 1;
        else if (ch === ')') depth -= 1;
        else if (depth === 0 && lower.startsWith(needle, i)) {
            parts.push(text.slice(start, i).trim());
            start = i + needle.length;
        }
    }
    parts.push(text.slice(start).trim());
    return parts.filter((part) => part.length > 0);
};

const hasTopLevelOr = (text: string): boolean => {
    let depth = 0;
    const lower = text.toLowerCase();
    for (let i = 0; i < text.length; i += 1) {
        const ch = text[i];
        if (ch === '(') depth += 1;
        else if (ch === ')') depth -= 1;
        else if (depth === 0 && lower.startsWith(' or ', i)) return true;
    }
    return false;
};

type Guest = {
    label: string;
    idleDays: number;
    windowDays: number;
    idleDefaultDays: number;
    regularGuest: boolean;
    anonymous: boolean;
    purged: boolean;
};

const migrations = (): string[] =>
    readdirSync('supabase/migrations')
        .filter((name) => name.endsWith('.sql'))
        .sort()
        .map((name) => readFileSync(`supabase/migrations/${name}`, 'utf8'));

const latestPurge = (sqls: string[]): string => {
    let body = '';
    for (const sql of sqls) {
        const matches = [
            ...sql.matchAll(/create or replace function public\.retention_purge_stale_guests \([^)]*\)[\s\S]*?\$\$;/gi),
        ];
        const last = matches.at(-1)?.[0];
        if (last) body = last;
    }
    if (!body) throw new Error('retention_purge_stale_guests is missing');
    return body;
};

const signatureIdleDays = (body: string): number => {
    const match = body.match(/p_idle\s+interval\s+default\s+(?:interval\s+)?'(\d+)\s+days?'/i);
    const days = match?.[1];
    if (!days) throw new Error('retention_purge_stale_guests has no p_idle default');
    return Number(days);
};

const scheduledIdleDays = (sqls: string[], signatureDefault: number): number => {
    let call = '';
    for (const sql of sqls) {
        for (const match of sql.matchAll(
            /cron\.schedule\s*\(\s*'retention-stale-guests'\s*,\s*'[^']*'\s*,\s*\$\$([\s\S]*?)\$\$\s*\)/gi,
        )) {
            call = match[1] ?? call;
        }
    }
    if (!call) throw new Error('retention-stale-guests is not scheduled');
    const explicit = call.match(/retention_purge_stale_guests\s*\(\s*interval\s+'(\d+)\s+days?'/i);
    if (explicit?.[1]) return Number(explicit[1]);
    if (/retention_purge_stale_guests\s*\(\s*\)/.test(call)) return signatureDefault;
    throw new Error(`unrecognized retention-stale-guests call: ${flat(call)}`);
};

const equalIdleIsDeleted = (body: string): boolean => {
    const matches = [
        ...body.matchAll(
            /retention_guest_last_active\s*\(\s*u\.id\s*\)\s*(<=|<)\s*now\(\)\s*-\s*(?:public\.)?retention_guest_idle_window/gi,
        ),
    ];
    const operator = matches.at(-1)?.[1];
    if (operator === '<') return false;
    if (operator === '<=') return true;
    throw new Error('purge comparison against retention_guest_idle_window is missing');
};

const proofGuests = (sql: string): Guest[] => {
    const start = sql.indexOf("-- D8: the owner's idle window");
    const end = sql.indexOf('-- Report:', start);
    if (start < 0 || end < 0) throw new Error('share_v2 proof is missing the link-guest idle cases');
    const section = sql.slice(start, end);
    const windows = new Map<number, { windowDays: number; idleDefaultDays: number }>();
    for (const match of section.matchAll(
        /retention_guest_idle_window\(pg_temp\.u\((\d+)\),\s*'(\d+)\s+days?'\)\s*=\s*interval\s+'(\d+)\s+days?'/g,
    )) {
        windows.set(Number(match[1]), { idleDefaultDays: Number(match[2]), windowDays: Number(match[3]) });
    }
    type Event =
        | { index: number; kind: 'idle'; user: number; days: number }
        | { index: number; kind: 'check'; name: string; user: number; purged: boolean };
    const events: Event[] = [];
    for (const match of section.matchAll(/pg_temp\.idle\(pg_temp\.u\((\d+)\),\s*(\d+)\)/g)) {
        events.push({ index: match.index ?? 0, kind: 'idle', user: Number(match[1]), days: Number(match[2]) });
    }
    for (const match of section.matchAll(
        /pg_temp\.chk\('(\d+[^']*)',\s*\$q\$select\s+(not\s+)?pg_temp\.exists_user\(pg_temp\.u\((\d+)\)\)\$q\$\)/g,
    )) {
        events.push({
            index: match.index ?? 0,
            kind: 'check',
            name: match[1] ?? '',
            user: Number(match[3]),
            purged: Boolean(match[2]),
        });
    }
    events.sort((a, b) => a.index - b.index);
    const idle = new Map<number, number>();
    const guests: Guest[] = [];
    for (const event of events) {
        if (event.kind === 'idle') {
            idle.set(event.user, event.days);
            continue;
        }
        const window = windows.get(event.user);
        const idleDays = idle.get(event.user);
        if (!window) throw new Error(`no idle window for ${event.name}`);
        if (idleDays === undefined) throw new Error(`no idle assignment before ${event.name}`);
        guests.push({
            label: event.name,
            idleDays,
            windowDays: window.windowDays,
            idleDefaultDays: window.idleDefaultDays,
            regularGuest: /regular guest/i.test(event.name),
            anonymous: true,
            purged: event.purged,
        });
    }
    return guests;
};

const staleGuestWhere = (section: string): string => {
    const marker = section.search(/\)\s*as\s+stale_guests\b/i);
    if (marker < 0) throw new Error('standing dry-run is missing stale_guests');
    let depth = 0;
    let open = -1;
    for (let i = marker; i >= 0; i -= 1) {
        const ch = section[i];
        if (ch === ')') depth += 1;
        else if (ch === '(') {
            depth -= 1;
            if (depth === 0) {
                open = i;
                break;
            }
        }
    }
    if (open < 0) throw new Error('stale_guests subquery is not closed');
    const subquery = section.slice(open, marker + 1);
    const whereAt = subquery.search(/\bwhere\b/i);
    if (whereAt < 0) throw new Error('stale_guests count has no where');
    return subquery.slice(whereAt + 'where'.length, -1).trim();
};

const cutoffDays = (expr: string, guest: Guest): number => {
    const text = flat(expr);
    const fixed = text.match(/^interval '(\d+) days?'$/i);
    if (fixed?.[1]) return Number(fixed[1]);
    const least = text.match(/^least\((.*)\)$/i);
    if (least?.[1]) {
        const args = splitTopLevel(least[1], ',');
        return Math.min(...args.map((arg) => cutoffDays(arg, guest)));
    }
    const window = text.match(
        /^(?:public\.)?retention_guest_idle_window\(\s*u\.id\s*,\s*interval '(\d+) days?'\s*\)$/i,
    );
    if (window?.[1]) return guest.regularGuest ? Number(window[1]) : guest.windowDays;
    throw new Error(`unrecognized stale_guests cutoff: ${text}`);
};

const termHolds = (term: string, guest: Guest): boolean => {
    const text = flat(term);
    if (/^u\.is_anonymous$/i.test(text)) return guest.anonymous;
    const comparison = text.match(
        /^(?:public\.)?retention_guest_last_active\(\s*u\.id\s*\)\s*(<=|<)\s*now\(\)\s*-\s*(.+)$/i,
    );
    if (!comparison) throw new Error(`unrecognized stale_guests term: ${text}`);
    const threshold = cutoffDays(comparison[2] ?? '', guest);
    return comparison[1] === '<=' ? guest.idleDays >= threshold : guest.idleDays > threshold;
};

const docCounts = (where: string, guest: Guest): boolean => {
    const text = flat(where);
    if (hasTopLevelOr(text)) throw new Error('stale_guests mixes OR into the purge predicate');
    return splitTopLevel(text, ' and ').every((term) => termHolds(term, guest));
};

const countedPhrase = (counted: boolean): string => (counted ? 'candidate=1' : 'candidate=0');

describe('standing stale-guest dry-run counts who retention-stale-guests deletes', () => {
    it('counts the link guest share_v2 case 240 deletes, and keeps the guests that case leaves', () => {
        const sqls = migrations();
        const purge = latestPurge(sqls);
        const idleDays = scheduledIdleDays(sqls, signatureIdleDays(purge));
        const guests = proofGuests(readFileSync('tests/sql/share_v2.sql', 'utf8'));
        expect(guests.some((guest) => guest.purged && guest.idleDays < idleDays)).toBe(true);
        expect(guests.some((guest) => !guest.purged && guest.idleDays < idleDays)).toBe(true);
        for (const guest of guests) {
            expect(guest.idleDefaultDays, guest.label).toBe(idleDays);
            if (guest.regularGuest) expect(guest.windowDays, guest.label).toBe(guest.idleDefaultDays);
        }

        const linkGuest = guests.find((guest) => guest.purged && !guest.regularGuest);
        if (!linkGuest) throw new Error('share_v2 proof never deletes a link guest');
        const equalIdleDeleted = equalIdleIsDeleted(purge);
        const scenarios: Guest[] = [
            ...guests,
            {
                label: `idle equal to the ${linkGuest.windowDays}-day owner window`,
                idleDays: linkGuest.windowDays,
                windowDays: linkGuest.windowDays,
                idleDefaultDays: linkGuest.idleDefaultDays,
                regularGuest: false,
                anonymous: true,
                purged: equalIdleDeleted,
            },
            {
                label: 'a regular guest idle exactly the job default',
                idleDays,
                windowDays: idleDays,
                idleDefaultDays: idleDays,
                regularGuest: true,
                anonymous: true,
                purged: equalIdleDeleted,
            },
            {
                label: 'a non-anonymous account',
                idleDays: linkGuest.idleDays,
                windowDays: linkGuest.windowDays,
                idleDefaultDays: linkGuest.idleDefaultDays,
                regularGuest: false,
                anonymous: false,
                purged: !/\bu\.is_anonymous\b/.test(purge),
            },
        ];

        const where = staleGuestWhere(between(deploy, '## Retention jobs\n', '\n## '));
        for (const guest of scenarios) {
            const counted = docCounts(where, guest);
            expect(
                counted,
                `${guest.label}: idle=${guest.idleDays}d owner window=${guest.windowDays}d, actual purge ${guest.purged ? 'deletes' : 'keeps'}; doc counts ${countedPhrase(counted)}`,
            ).toBe(guest.purged);
        }
    });
});
