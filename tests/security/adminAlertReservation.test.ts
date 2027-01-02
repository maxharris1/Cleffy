// @vitest-environment node
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { ADMIN_ALERT_RESERVATIONS } from '../../supabase/functions/_shared/adminAlertReservation';

const QUOTED = /(?:return|then|else|\?|:)\s+'([^']+)'/g;
const FUNCTION_HEADER = /create\s+or\s+replace\s+function\s+public\.reserve_admin_activity_alert\b/i;

const FIX =
    'Make ADMIN_ALERT_RESERVATIONS in supabase/functions/_shared/adminAlertReservation.ts, ' +
    'the return literals of reserve_admin_activity_alert, and the return literals of fakeLimiterRpc the same set. ' +
    'Handle every outcome in drainAdminAlerts: an unhandled reservation falls through and sends, ' +
    'and one missing from the list is treated as unavailable.';

const outcomesIn = (source: string): string[] =>
    [...new Set([...source.replace(/--[^\n]*/g, '').matchAll(QUOTED)].map((match) => match[1]!))].sort();

const functionBody = (text: string): string | null => {
    const at = text.search(FUNCTION_HEADER);
    if (at < 0) return null;
    const open = text.indexOf('$$', at);
    const close = open < 0 ? -1 : text.indexOf('$$', open + 2);
    if (close < 0) return null;
    return text.slice(open + 2, close);
};

const latestReserveBodyFrom = (files: { name: string; text: string }[]): string => {
    let body = '';
    for (const file of [...files].sort((a, b) => a.name.localeCompare(b.name))) {
        body = functionBody(file.text) ?? body;
    }
    return body;
};

const latestReserveBody = (): string => {
    const dir = join(process.cwd(), 'supabase/migrations');
    return latestReserveBodyFrom(
        readdirSync(dir)
            .filter((entry) => entry.endsWith('.sql'))
            .map((name) => ({ name, text: readFileSync(join(dir, name), 'utf8') })),
    );
};

const fakeReserveBody = (): string => {
    const text = readFileSync(join(process.cwd(), 'supabase/functions/_shared/adminAlerts_test.ts'), 'utf8');
    const start = text.indexOf('const reserve = ');
    const end = text.indexOf('const recordUnsent', start);
    return text.slice(start, end);
};

const drift = (label: string, actual: readonly string[], listed: readonly string[]): string | null =>
    actual.join() === listed.join()
        ? null
        : `${label} returns [${actual.join(', ')}] but ADMIN_ALERT_RESERVATIONS is [${listed.join(', ')}]. ${FIX}`;

describe('admin alert reservation outcomes', () => {
    const listed = [...ADMIN_ALERT_RESERVATIONS].sort();
    const sql = outcomesIn(latestReserveBody());
    const fake = outcomesIn(fakeReserveBody());

    it('names the same outcomes in SQL, ADMIN_ALERT_RESERVATIONS, and the Deno fake', () => {
        expect(sql.length).toBeGreaterThan(0);
        expect(fake.length).toBeGreaterThan(0);
        expect(
            [drift('reserve_admin_activity_alert', sql, listed), drift('fakeLimiterRpc', fake, listed)].filter(Boolean),
        ).toEqual([]);
    });

    it('counts a hyphenated return that replaced only one copy of hour_full', () => {
        const real = readFileSync(
            join(process.cwd(), 'supabase/migrations/20261216120000_defer_admin_alert_suppression.sql'),
            'utf8',
        );
        const body = functionBody(real)?.replace("return 'hour_full';", "return 'hour-full';") ?? '';
        const outcomes = outcomesIn(body);
        expect(outcomes).toContain('hour-full');
        expect(outcomes).toContain('hour_full');
        expect(drift('reserve_admin_activity_alert', outcomes, listed)).not.toBeNull();
    });

    it('reads a later definition whose header is uppercase and whose outcome was renamed', () => {
        const real = readFileSync(
            join(process.cwd(), 'supabase/migrations/20261216120000_defer_admin_alert_suppression.sql'),
            'utf8',
        );
        const newer = real
            .replace(/create or replace function/i, 'CREATE OR REPLACE FUNCTION')
            .replaceAll("'hour_pending'", "'hour_hold'");
        const outcomes = outcomesIn(
            latestReserveBodyFrom([
                { name: '20261216120000_defer_admin_alert_suppression.sql', text: real },
                { name: '20261217120000_next.sql', text: newer },
            ]),
        );
        expect(outcomes).toContain('hour_hold');
        expect(outcomes).not.toContain('hour_pending');
        expect(drift('reserve_admin_activity_alert', outcomes, listed)).not.toBeNull();
    });
});
