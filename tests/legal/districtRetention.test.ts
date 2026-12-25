import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import {
    buildDistrictNotice,
    type DeliverDeps,
    deliverDistrictNotices,
    type DistrictNoticeMessage,
    type MailReservation,
    NOTICE_BATCH,
    NOTICE_OUTBOX,
    noticeIdempotencyKey,
    noticeOutcomeOf,
    type NoticeSendOutcome,
    type DistrictNoticeRow,
} from '../../supabase/functions/_shared/districtNotice';
import { MAIL_CATEGORY_CAPS, MAIL_WINDOW_MS, mailLimit } from '../../supabase/functions/_shared/mailBudget';
import { resendIdempotencyKey, sendViaResend } from '../../supabase/functions/_shared/resendDelivery';

/**
 * District retention (decision 1): the export notice and the purge's shape.
 * The purge itself is proven against a database by tests/sql/district_retention.sql
 * (notice, soft delete, cancel on renewal, restore wins, hard delete, counts).
 */
const read = (path: string): string => readFileSync(resolve(process.cwd(), path), 'utf8');

const row = (id: number, overrides: Partial<DistrictNoticeRow> = {}): DistrictNoticeRow => ({
    id,
    to_email: `owner${id}@example.invalid`,
    studio_name: 'Springfield Schools',
    contract_ends_at: '2026-09-30T00:00:00Z',
    purge_not_before: '2026-11-04T00:00:00Z',
    created_at: '2026-10-17T03:57:00Z',
    ...overrides,
});

describe('the district export notice', () => {
    it('says what goes, when, what stays, and how to export or stop it', () => {
        const { subject, text } = buildDistrictNotice(row(1));
        expect(subject).toBe("Cleffy will delete Springfield Schools's district data on or after 4 November 2026");
        expect(text).toContain('ended on 30 September 2026');
        expect(text).toContain('On or after 4 November 2026 we will delete');
        expect(text).toMatch(/student accounts your district's teachers added for the district/);
        expect(text).toContain('Students a teacher added to their own private roster');
        expect(text).toMatch(
            /Teachers' own Cleffy accounts and the scores they uploaded are theirs and are not deleted/,
        );
        expect(text).toContain('export it before 4 November 2026');
        expect(text).toContain('support@cleffy.io');
    });
});

const noticeSender = read('supabase/functions/district-retention-notices/index.ts');

/** Every reservation is granted; `released` counts the ones handed back. */
const openBudget = () => {
    const budget = { reserved: 0, released: 0 };
    const reserve = vi.fn(async (): Promise<MailReservation> => {
        budget.reserved += 1;
        return {
            ok: true,
            release: async () => {
                budget.released += 1;
            },
        };
    });
    return { budget, reserve };
};

const deps = (overrides: Partial<DeliverDeps> = {}): DeliverDeps => ({
    claim: async () => [row(1), row(2)],
    reserve: openBudget().reserve,
    hourlyLimit: MAIL_CATEGORY_CAPS.retentionNotice.hour,
    send: vi.fn(async () => 'sent' as const),
    finish: vi.fn(async () => true),
    defer: vi.fn(async () => true),
    ...overrides,
});

describe('delivering notices', () => {
    it('marks a sent notice sent, and a rejected one failed (retried next run, never counted as sent)', async () => {
        const finish = vi.fn(async () => true);
        const send = vi.fn(async (to: string): Promise<NoticeSendOutcome> =>
            to === 'owner2@example.invalid' ? 'rejected' : 'sent',
        );
        const result = await deliverDistrictNotices(deps({ send, finish }));
        expect(result).toEqual({ claimed: 2, sent: 1, failed: 1, deferred: 0 });
        expect(finish).toHaveBeenCalledWith(1, null);
        expect(finish).toHaveBeenCalledWith(2, 'send rejected');
    });

    it('a send that throws is an unknown outcome, and the rest still go', async () => {
        const finish = vi.fn(async () => true);
        let calls = 0;
        const send = vi.fn(async () => {
            calls += 1;
            if (calls === 1) {
                throw new Error('network');
            }
            return 'sent' as const;
        });
        const result = await deliverDistrictNotices(deps({ send, finish }));
        expect(result).toEqual({ claimed: 2, sent: 1, failed: 1, deferred: 0 });
        expect(finish).toHaveBeenNthCalledWith(1, 1, 'send outcome unknown');
        expect(finish).toHaveBeenNthCalledWith(2, 2, null);
    });

    it('without a mail key nothing counts as sent', async () => {
        const finish = vi.fn(async () => true);
        await deliverDistrictNotices(deps({ claim: async () => [row(1)], send: async () => 'unconfigured', finish }));
        expect(finish).toHaveBeenCalledWith(1, 'mail is not configured');
    });

    it('claims a bounded batch, no more than an hour of the budget, and reports a failed claim', async () => {
        const claim = vi.fn(async () => null);
        expect(await deliverDistrictNotices(deps({ claim }))).toBeNull();
        expect(claim).toHaveBeenCalledWith(Math.min(NOTICE_BATCH, MAIL_CATEGORY_CAPS.retentionNotice.hour));
        expect(NOTICE_BATCH).toBeLessThanOrEqual(20);
        const none = vi.fn(async () => []);
        expect(await deliverDistrictNotices(deps({ claim: none, hourlyLimit: 0 }))).toEqual({
            claimed: 0,
            sent: 0,
            failed: 0,
            deferred: 0,
        });
        expect(none).not.toHaveBeenCalled();
    });
});

describe('the shared mail budget (Codex round 2, new major 2)', () => {
    it('reserves before every send, and never sends without a reservation', async () => {
        const order: string[] = [];
        const result = await deliverDistrictNotices(
            deps({
                reserve: async () => {
                    order.push('reserve');
                    return { ok: true, release: async () => undefined };
                },
                send: async () => {
                    order.push('send');
                    return 'sent';
                },
            }),
        );
        expect(result?.sent).toBe(2);
        expect(order).toEqual(['reserve', 'send', 'reserve', 'send']);
    });

    it('once the budget is spent, defers that notice and every one after it, unsent and retryable', async () => {
        let granted = 1;
        const send = vi.fn(async () => 'sent' as const);
        const finish = vi.fn(async () => true);
        const defer = vi.fn(async () => true);
        const reserve = vi.fn(async (): Promise<MailReservation> =>
            granted-- > 0 ? { ok: true, release: async () => undefined } : { ok: false, retryAfterSec: 900 },
        );
        const result = await deliverDistrictNotices(
            deps({ claim: async () => [row(1), row(2), row(3)], reserve, send, finish, defer }),
        );
        expect(result).toEqual({ claimed: 3, sent: 1, failed: 0, deferred: 2 });
        expect(send).toHaveBeenCalledTimes(1);
        expect(finish).toHaveBeenCalledTimes(1);
        expect(defer.mock.calls).toEqual([[2], [3]]);
        // Asked once more after the first refusal? No: the window will not reopen mid-batch.
        expect(reserve).toHaveBeenCalledTimes(2);
    });

    it('a reservation that errors is a spent budget, never a send', async () => {
        const send = vi.fn(async () => 'sent' as const);
        const defer = vi.fn(async () => true);
        const result = await deliverDistrictNotices(
            deps({ reserve: async () => Promise.reject(new Error('rpc down')), send, defer }),
        );
        expect(result).toEqual({ claimed: 2, sent: 0, failed: 0, deferred: 2 });
        expect(send).not.toHaveBeenCalled();
    });

    it('hands the reservation back when no mail went out, and keeps it when the send may have', async () => {
        const { budget, reserve } = openBudget();
        const outcomes = ['rejected', 'unconfigured', 'throw', 'unknown', 'sent'] as const;
        let i = 0;
        const send = vi.fn(async (): Promise<NoticeSendOutcome> => {
            const outcome = outcomes[i++];
            if (outcome === 'throw') {
                throw new Error('connection reset after the request was written');
            }
            return outcome!;
        });
        await deliverDistrictNotices(
            deps({ claim: async () => [row(1), row(2), row(3), row(4), row(5)], reserve, send }),
        );
        expect(budget).toEqual({ reserved: 5, released: 2 });
    });

    it('gives every delivery a provider idempotency key, stable for the notice, new for a new cycle', async () => {
        const send = vi.fn(async () => 'sent' as const);
        await deliverDistrictNotices(deps({ claim: async () => [row(7)], send }));
        const key = noticeIdempotencyKey(row(7));
        expect(send).toHaveBeenCalledWith('owner7@example.invalid', buildDistrictNotice(row(7)), key);
        expect(noticeIdempotencyKey(row(7))).toBe(key);
        expect(noticeIdempotencyKey(row(7, { created_at: '2026-11-01T00:00:00Z' }))).not.toBe(key);
        expect(noticeIdempotencyKey(row(8))).not.toBe(key);
    });

    it('the key is the shared helper’s key for this outbox row, and the same on every attempt', () => {
        const ms = Date.parse(row(7).created_at);
        expect(noticeIdempotencyKey(row(7))).toBe(resendIdempotencyKey(NOTICE_OUTBOX, `7_${ms}`));
        expect(noticeIdempotencyKey(row(7))).toBe('district-retention-notice-7_' + ms);
    });

    it('integration: against the real retentionNotice windows, never more than its hour and day caps go out', async () => {
        // A sliding-window limiter like check_edge_rate_limit, keyed as the
        // sender keys it, sized by mailLimit() from the canonical split.
        let now = Date.parse('2026-10-21T00:00:00Z');
        const buckets = new Map<string, number[]>();
        const windows = (['hour', 'day'] as const).map((w) => ({ key: w, ...mailLimit('retentionNotice', w) }));
        const reserve = async (): Promise<MailReservation> => {
            const taken: string[] = [];
            for (const { key, limit, windowMs } of windows) {
                const hits = (buckets.get(key) ?? []).filter((t) => t > now - windowMs);
                if (hits.length >= limit) {
                    for (const k of taken) {
                        buckets.get(k)!.pop();
                    }
                    return { ok: false, retryAfterSec: 60 };
                }
                buckets.set(key, [...hits, now]);
                taken.push(key);
            }
            return { ok: true, release: async () => taken.forEach((k) => buckets.get(k)!.pop()) };
        };
        // Sixty districts' notices queued at once; the sender is woken every 10 minutes for two days.
        const queue = Array.from({ length: 60 }, (_, i) => row(i + 1));
        const sentAt: number[] = [];
        for (let tick = 0; tick < 6 * 48; tick += 1) {
            await deliverDistrictNotices(
                deps({
                    claim: async (limit) => queue.splice(0, limit),
                    reserve,
                    hourlyLimit: windows[0]!.limit,
                    send: async () => {
                        sentAt.push(now);
                        return 'sent';
                    },
                    defer: async (id) => {
                        queue.unshift(row(id));
                        return true;
                    },
                }),
            );
            now += 10 * 60_000;
        }
        const most = (windowMs: number): number =>
            Math.max(...sentAt.map((t) => sentAt.filter((u) => u >= t && u < t + windowMs).length));
        expect(MAIL_CATEGORY_CAPS.retentionNotice).toEqual({ hour: 5, day: 25 });
        expect(most(MAIL_WINDOW_MS.hour)).toBeLessThanOrEqual(5);
        expect(most(MAIL_WINDOW_MS.day)).toBeLessThanOrEqual(25);
        // And the budget is used, not just respected: 25 the first day, the rest the next.
        expect(sentAt.length).toBe(50);
        expect(queue).toHaveLength(10);
    });

    it('the Deno sender reserves the retentionNotice share before calling Resend, with the idempotency key', () => {
        expect(noticeSender).toContain("mailLimit('retentionNotice', 'hour', env)");
        expect(noticeSender).toContain("mailLimit('retentionNotice', 'day', env)");
        expect(noticeSender).toMatch(/const gate = await checkRateLimit\(key, limit, windowMs\);/);
        expect(noticeSender).toMatch(/sendViaResend\(\{[^}]*idempotencyKey,/);
        expect(noticeSender).toMatch(/reserve,\s+hourlyLimit: BUDGET\[0\]\[1\]\.limit,\s+send,/);
        expect(noticeSender).toContain("admin.rpc('defer_district_retention_notice'");
        // One call site to Resend, inside the send deliverDistrictNotices only reaches with a reservation.
        expect(noticeSender.match(/sendViaResend\(/g)).toHaveLength(1);
    });
});

describe('the district purge’s scope (20261021120800)', () => {
    const sqlProof = read('tests/sql/district_student_scope.sql');

    it('student-provision asks before any account exists, and writes the checked district on both paths', () => {
        const provision = read('supabase/functions/student-provision/index.ts');
        const create = provision.slice(provision.indexOf('const createStudent = async'));
        const check = create.indexOf('checkDistrictChoice(');
        expect(check).toBeGreaterThan(-1);
        expect(create.indexOf('checkRosterStock(')).toBeGreaterThan(check);
        expect(create.indexOf('createEmailStudent(admin')).toBeGreaterThan(check);
        expect(provision.match(/district_studio_id: districtStudioId,/g)).toHaveLength(2);
    });

    it('is proven against a database for a private roster, a departed teacher and two districts', () => {
        for (const check of [
            'a private student provisioned before the teacher joined a district belongs to no district',
            'a seated teacher who names no district provisions a private student',
            'a teacher cannot provision into a district they are not in',
            "a backfill never revisits a row decided at provisioning, a seated teacher''s private student included",
            'a seat or ownership when the student was created is not evidence: with no record, no legacy row is attributed',
            "a departed teacher''s legacy student is attributed within the seat''s tenure, start to end",
            'but never on evidence outside the tenure: before the seat started, or once it ended',
            "never a student created before the district existed, the owner''s own included (before its contract, before its studio)",
            'evidence naming two districts is ambiguous: the student stays unattributed',
            'the run returns and logs its counts, attributed and skipped by reason',
            "the hard delete removes the districts'' students, the departed teacher''s l1 included",
            "and never a private student (p1 from before joining, p2 added privately while seated, l2 from after leaving, oa0 from before the district), nor Q''s",
        ]) {
            expect(sqlProof).toContain(check);
        }
    });
});

describe('an unknown send outcome (Cleffy round-3 addendum, same contract as #62)', () => {
    /** sendViaResend, as the Deno sender calls it, against a scripted Resend. */
    const resendWith = (answers: Array<Response | Error>) => {
        const keys: string[] = [];
        const fetchFn = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
            keys.push(new Headers(init?.headers).get('Idempotency-Key') ?? '');
            const answer = answers.shift();
            if (!answer || answer instanceof Error) {
                throw answer ?? new Error('no scripted answer');
            }
            return answer;
        });
        const send = async (to: string, message: DistrictNoticeMessage, idempotencyKey: string) =>
            noticeOutcomeOf(
                await sendViaResend({
                    apiKey: 're_test_placeholder',
                    idempotencyKey,
                    email: { from: 'Cleffy <noreply@cleffy.io>', to: [to], ...message },
                    fetch: fetchFn as unknown as typeof fetch,
                }),
            );
        return { send, keys, fetchFn };
    };
    const json = (status: number, body: unknown) =>
        new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

    it('keeps the reservation on a 5xx, a timeout or a dropped connection, and retries the row', async () => {
        for (const answer of [
            json(503, { name: 'internal_server_error' }),
            json(500, {}),
            Object.assign(new Error('aborted'), { name: 'AbortError' }),
            new TypeError('connection reset'),
        ]) {
            const { budget, reserve } = openBudget();
            const finish = vi.fn(async () => true);
            const { send } = resendWith([answer]);
            const result = await deliverDistrictNotices(deps({ claim: async () => [row(1)], reserve, send, finish }));
            expect(result).toEqual({ claimed: 1, sent: 0, failed: 1, deferred: 0 });
            expect(budget).toEqual({ reserved: 1, released: 0 });
            // Finished with an error, so the next run claims it again.
            expect(finish).toHaveBeenCalledWith(1, 'send outcome unknown');
        }
    });

    it('refunds the reservation only on a definite rejection', async () => {
        for (const answer of [json(422, { name: 'validation_error' }), json(400, {}), json(403, {})]) {
            const { budget, reserve } = openBudget();
            const finish = vi.fn(async () => true);
            const { send } = resendWith([answer]);
            await deliverDistrictNotices(deps({ claim: async () => [row(1)], reserve, send, finish }));
            expect(budget).toEqual({ reserved: 1, released: 1 });
            expect(finish).toHaveBeenCalledWith(1, 'send rejected');
        }
        // And on a 409 (a request with this key is in flight, or already went): never.
        const { budget, reserve } = openBudget();
        const { send } = resendWith([json(409, { name: 'concurrent_idempotent_requests' })]);
        await deliverDistrictNotices(deps({ claim: async () => [row(1)], reserve, send }));
        expect(budget).toEqual({ reserved: 1, released: 0 });
    });

    it('retries an unknown send with the same Idempotency-Key, which Resend answers once', async () => {
        const { budget, reserve } = openBudget();
        const finish = vi.fn(async () => true);
        const { send, keys } = resendWith([new TypeError('connection reset'), json(200, { id: 'email_1' })]);
        // Two runs claim the same outbox row: the first loses Resend's answer.
        const first = await deliverDistrictNotices(deps({ claim: async () => [row(7)], reserve, send, finish }));
        const second = await deliverDistrictNotices(deps({ claim: async () => [row(7)], reserve, send, finish }));
        expect(first?.failed).toBe(1);
        expect(second?.sent).toBe(1);
        expect(keys).toEqual([noticeIdempotencyKey(row(7)), noticeIdempotencyKey(row(7))]);
        expect(keys[0]).toBe(resendIdempotencyKey(NOTICE_OUTBOX, `7_${Date.parse(row(7).created_at)}`));
        // Neither attempt's reservation was handed back.
        expect(budget).toEqual({ reserved: 2, released: 0 });
        expect(finish.mock.calls).toEqual([
            [7, 'send outcome unknown'],
            [7, null],
        ]);
    });

    it('without a key nothing is requested, and the reservation goes back', async () => {
        const { budget, reserve } = openBudget();
        const finish = vi.fn(async () => true);
        const fetchFn = vi.fn();
        const send = async (to: string, message: DistrictNoticeMessage, idempotencyKey: string) =>
            noticeOutcomeOf(
                await sendViaResend({
                    apiKey: undefined,
                    idempotencyKey,
                    email: { from: 'Cleffy <noreply@cleffy.io>', to: [to], ...message },
                    fetch: fetchFn as unknown as typeof fetch,
                }),
            );
        await deliverDistrictNotices(deps({ claim: async () => [row(1)], reserve, send, finish }));
        expect(fetchFn).not.toHaveBeenCalled();
        expect(budget).toEqual({ reserved: 1, released: 1 });
        expect(finish).toHaveBeenCalledWith(1, 'mail is not configured');
    });

    it('the Deno sender calls Resend only through the shared helper, mapping its outcome without refunding on doubt', () => {
        expect(noticeSender).toContain("import { sendViaResend } from '../_shared/resendDelivery.ts';");
        expect(noticeSender).not.toMatch(/api\.resend\.com|await fetch\(/);
        expect(noticeSender).toMatch(/const outcome = noticeOutcomeOf\(result\);/);
        expect(noticeOutcomeOf({ outcome: 'unknown', reason: 'http_503' })).toBe('unknown');
        expect(noticeOutcomeOf({ outcome: 'something new', reason: 'x' })).toBe('unknown');
        expect(noticeOutcomeOf({ outcome: 'rejected', reason: 'unconfigured' })).toBe('unconfigured');
        expect(noticeOutcomeOf({ outcome: 'rejected', reason: 'http_422' })).toBe('rejected');
    });
});
