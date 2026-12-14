// @vitest-environment node
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { ADMIN_ALERT_RESERVATIONS } from '../../supabase/functions/_shared/adminAlertReservation';

const QUOTED = /(?:return|then|else|\?|:)\s+'([a-z][a-z0-9_]*)'/g;

const FIX =
    'Make ADMIN_ALERT_RESERVATIONS in supabase/functions/_shared/adminAlertReservation.ts, ' +
    'the return literals of reserve_admin_activity_alert, and the return literals of fakeLimiterRpc the same set. ' +
    'Handle every outcome in drainAdminAlerts: an unhandled reservation falls through and sends, ' +
    'and one missing from the list is treated as unavailable.';

const outcomesIn = (source: string): string[] =>
    [...new Set([...source.matchAll(QUOTED)].map((match) => match[1]!))].sort();

const latestReserveBody = (): string => {
    const dir = join(process.cwd(), 'supabase/migrations');
    let body = '';
    for (const name of readdirSync(dir)
        .filter((entry) => entry.endsWith('.sql'))
        .sort()) {
        const text = readFileSync(join(dir, name), 'utf8');
        const at = text.search(/create or replace function public\.reserve_admin_activity_alert\b/);
        if (at < 0) continue;
        const open = text.indexOf('$$', at);
        const close = text.indexOf('$$', open + 2);
        body = text.slice(open + 2, close);
    }
    return body;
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
});
