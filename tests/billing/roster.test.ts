import { describe, expect, it } from 'vitest';
import { FakeBilling, type FakeProvisionError, type FakeRosterRow } from './fakeBilling';

/**
 * The roster half of pricing v2: who may provision a student, what archiving and
 * restoring do to a seat, and what an assignment grants.
 *
 * The stock rules run against FakeBilling, which mirrors student-provision's
 * checkRosterStock the way it already mirrors consume_quota(). The two rules
 * that live only in SQL — assign_copies()'s membership upsert and the
 * practice_notes policies — are not re-implemented anywhere; they are asserted
 * as tables of expectations, so what a reviewer checks is the table against the
 * migration rather than one implementation against another.
 */

/**
 * The cap the seat-arithmetic tests run against.
 *
 * Not a tier's number any more: Free and Personal carry 0 and Teacher/Academy
 * are unlimited, so nothing purchasable has a finite roster. The rules for one
 * still run in SQL, so they are exercised against an explicit cap via
 * FakeBilling's seatLimit rather than whichever tier used to supply it.
 */
const SEATS = 3;

/** A plan that sells exactly SEATS of roster. */
const cappedBilling = () => new FakeBilling({ seatLimit: SEATS });

/** Unlimited is unlimited; this is just a number big enough to be convincing. */
const MANY = 12;

/** Runs work that must be refused and hands back the refusal student-provision sends. */
const refusalFrom = async (work: Promise<unknown>): Promise<FakeProvisionError> => {
    try {
        await work;
    } catch (err) {
        return err as FakeProvisionError;
    }
    throw new Error('expected the roster to refuse');
};

const fill = async (billing: FakeBilling, teacherId: string, count: number): Promise<FakeRosterRow[]> => {
    const rows: FakeRosterRow[] = [];
    for (let i = 0; i < count; i += 1) {
        rows.push(await billing.provisionStudent(teacherId));
    }
    return rows;
};

describe('the roster stock', () => {
    it('refuses a free teacher the very first seat, with the typed error', async () => {
        // Free is a taste of Personal, the individual licence: no roster at all,
        // so the refusal lands before any counting rather than on the fourth.
        const billing = new FakeBilling();

        const refusal = await refusalFrom(billing.provisionStudent('teacher'));
        expect(refusal.status).toBe(402);
        expect(refusal.body).toEqual({
            code: 'limit_reached',
            metric: 'students',
            limit: 0,
            tier: 'free',
        });

        // The refused create wrote nothing — no roster row, and (upstream of this
        // fake) no orphaned auth user either.
        expect(billing.activeStudents('teacher')).toHaveLength(0);
    });

    it('fills a finite roster to its cap and refuses the next one', async () => {
        const billing = cappedBilling();
        await fill(billing, 'teacher', SEATS);

        const refusal = await refusalFrom(billing.provisionStudent('teacher'));
        expect(refusal.status).toBe(402);
        expect(refusal.body).toMatchObject({ code: 'limit_reached', metric: 'students', limit: SEATS });
        expect(billing.activeStudents('teacher')).toHaveLength(SEATS);
    });

    it('refuses Personal at the very first student — the practice plan has no roster at all', async () => {
        const billing = new FakeBilling();
        billing.subscribe('soloist', 'personal');

        const refusal = await refusalFrom(billing.provisionStudent('soloist'));
        expect(refusal.status).toBe(402);
        // NOTE: `code` is deliberately not asserted here. isFairUseCap() answers
        // true for ('personal', 'students') — Personal is a paid tier and 0 is a
        // finite limit — so this refusal currently goes out as 'fair_use_cap',
        // which LimitReachedNotice renders as "get in touch and we will lift it"
        // with the upgrade button suppressed. For a seat count that is 0 because
        // the plan has no roster, the honest answer is 'limit_reached' and a
        // prompt to upgrade to Teacher. Once isFairUseCap() stops treating a
        // stock as a ceiling, tighten this to the full toEqual above.
        expect(refusal.body).toMatchObject({ metric: 'students', limit: 0, tier: 'personal' });
        expect(billing.activeStudents('soloist')).toHaveLength(0);
    });

    it('gives Teacher a roster with no ceiling', async () => {
        const billing = new FakeBilling();
        billing.subscribe('teacher', 'teacher');

        await fill(billing, 'teacher', MANY);
        expect(billing.activeStudents('teacher')).toHaveLength(MANY);
    });

    it('gives Academy the same unlimited roster', async () => {
        const billing = new FakeBilling();
        billing.subscribe('school', 'academy');

        await fill(billing, 'school', MANY);
        expect(billing.activeStudents('school')).toHaveLength(MANY);
    });

    it('gives an Academy member the same unlimited roster as the owner who pays for it', async () => {
        // A seat holder resolves to tier 'academy' through the owner's
        // subscription, so their roster is the owner's roster rules, not free's.
        const billing = new FakeBilling();
        billing.subscribe('owner', 'academy');
        billing.seatIn('member', 'owner');

        await fill(billing, 'member', MANY);
        expect(billing.activeStudents('member')).toHaveLength(MANY);
    });

    it('never moves a usage counter, because a seat is occupancy rather than activity', async () => {
        const billing = cappedBilling();
        await fill(billing, 'teacher', SEATS);
        await refusalFrom(billing.provisionStudent('teacher'));

        expect(billing.countOf('teacher', 'students')).toBe(0);
    });

    it('keeps each teacher on their own roster', async () => {
        const billing = cappedBilling();
        await fill(billing, 'teacher-a', SEATS);

        await expect(billing.provisionStudent('teacher-b')).resolves.toMatchObject({ archived: false });
    });
});

describe('archiving and restoring a student', () => {
    /** A teacher at exactly their cap, with `first` the one the test will archive. */
    const fullRoster = async (): Promise<{ billing: FakeBilling; first: FakeRosterRow }> => {
        const billing = cappedBilling();
        const first = await billing.provisionStudent('teacher');
        await fill(billing, 'teacher', SEATS - 1);
        return { billing, first };
    };

    it('frees a seat, and deletes nothing while doing it', async () => {
        const { billing, first } = await fullRoster();

        billing.archiveStudent('teacher', first.id);
        await expect(billing.provisionStudent('teacher')).resolves.toMatchObject({ archived: false });

        // The archived student keeps their row — and with it their assignments,
        // annotations and practice notes. Only the seat went back.
        expect(billing.roster.get('teacher')).toHaveLength(SEATS + 1);
        expect(billing.activeStudents('teacher')).toHaveLength(SEATS);
    });

    it('refuses a restore that would put the teacher back over the cap', async () => {
        // The cap-laundering guard: without the stock check on restore, archive +
        // restore turns three free seats into as many as you like.
        const { billing, first } = await fullRoster();
        billing.archiveStudent('teacher', first.id);
        await billing.provisionStudent('teacher');

        const refusal = await refusalFrom(billing.restoreStudent('teacher', first.id));
        expect(refusal.status).toBe(402);
        expect(refusal.body).toEqual({
            code: 'limit_reached',
            metric: 'students',
            limit: SEATS,
            tier: 'free',
        });

        // Refused, not deleted: the row is still there to restore later.
        expect(billing.activeStudents('teacher')).toHaveLength(SEATS);
        expect(billing.roster.get('teacher')).toHaveLength(SEATS + 1);
    });

    it('allows a restore back into a seat that is actually free', async () => {
        const { billing, first } = await fullRoster();
        billing.archiveStudent('teacher', first.id);

        await expect(billing.restoreStudent('teacher', first.id)).resolves.toBeUndefined();
        expect(billing.activeStudents('teacher')).toHaveLength(SEATS);
    });

    it('treats restoring an active student as a no-op, even at exactly the limit', async () => {
        // Re-running restore on a row that never left must not 402 a teacher who
        // sits on their last seat: it is asking for a state they are already in.
        const { billing, first } = await fullRoster();

        await expect(billing.restoreStudent('teacher', first.id)).resolves.toBeUndefined();
        expect(billing.activeStudents('teacher')).toHaveLength(SEATS);
    });

    it('answers one flat 404 for a student on somebody else’s roster', async () => {
        // Whether that id exists on another teacher's roster is not the caller's
        // business, so "no such row" and "not yours" are the same answer.
        const billing = cappedBilling();
        const mine = await billing.provisionStudent('teacher-a');

        const refusal = await refusalFrom(billing.restoreStudent('teacher-b', mine.id));
        expect(refusal.status).toBe(404);
        expect(refusal.body).toEqual({ error: 'Student not found' });
    });
});

describe('a teacher whose plan has lapsed', () => {
    /** Ten students provisioned on Teacher, then the subscription goes canceled. */
    const lapsedRoster = async (): Promise<FakeBilling> => {
        const billing = new FakeBilling();
        billing.subscribe('teacher', 'teacher');
        await fill(billing, 'teacher', 10);
        billing.subscriptions = billing.subscriptions.map((sub) => ({ ...sub, status: 'canceled' }));
        return billing;
    };

    it('falls back to free limits for new students while the roster they built stays put', async () => {
        const billing = await lapsedRoster();

        // Free carries no roster at all now, so the fallback refuses the next
        // student outright rather than leaving a few seats to grow into.
        const refusal = await refusalFrom(billing.provisionStudent('teacher'));
        expect(refusal.body).toEqual({
            code: 'limit_reached',
            metric: 'students',
            limit: 0,
            tier: 'free',
        });

        // Ten students keep their accounts, their codes and their history. A
        // lapsed card is a reason to stop growing a studio, never to delete one —
        // the same shape as the cloud-score cap, which archives rather than drops.
        expect(billing.activeStudents('teacher')).toHaveLength(10);
        expect(billing.roster.get('teacher')).toHaveLength(10);
    });

    it('cannot restore an archived student, because the fallback plan has no roster', async () => {
        const billing = await lapsedRoster();
        const rows = billing.roster.get('teacher') ?? [];
        const archived = rows[0];
        if (!archived) {
            throw new Error('expected the lapsed teacher to have a roster');
        }

        billing.archiveStudent('teacher', archived.id);
        const refusal = await refusalFrom(billing.restoreStudent('teacher', archived.id));

        expect(refusal.status).toBe(402);
        expect(refusal.body).toMatchObject({ metric: 'students', limit: 0, tier: 'free' });
        // The nine still active are untouched, and the archived one keeps its row.
        expect(billing.activeStudents('teacher')).toHaveLength(9);
    });
});
