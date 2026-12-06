import { describe, expect, it } from 'vitest';

import {
    type EdgeSnapshot,
    type InsetSettleState,
    MAX_RETRY_FRAMES,
    onInsetFrame,
    onInsetSignal,
    onInsetViewChanged,
    type ReportedEdges,
} from '@/features/viewer/insetSettle';

const notice = {};

const at = (inset: number, overrides: Partial<EdgeSnapshot> = {}): EdgeSnapshot => ({
    inset,
    toolbar: { height: 56, aboveInset: 18, covered: 74 + inset },
    docks: new Map(),
    width: 390,
    height: 664,
    ...overrides,
});

const synced = (live: EdgeSnapshot): ReportedEdges => ({
    inset: live.inset,
    toolbarBottom: live.toolbar ? Math.round(live.toolbar.covered) : 0,
    width: live.width,
    height: live.height,
    docksPublished: true,
});

const stale: ReportedEdges = synced(at(0));

const settledAt = (live: EdgeSnapshot, obscuredBottom = 122) => {
    const { state } = onInsetFrame({ phase: 'uninitialized' }, live, synced(live), obscuredBottom);
    expect(state.phase).toBe('settled');
    return state;
};

const frame = (state: InsetSettleState, live: EdgeSnapshot, reported = synced(live), obscuredBottom = 122) =>
    onInsetFrame(state, live, reported, obscuredBottom);

describe('insetSettle', () => {
    it('waits in uninitialized until every report is synced', () => {
        const live = at(0);
        const waiting = frame({ phase: 'uninitialized' }, live, { ...synced(live), docksPublished: false });
        expect(waiting).toEqual({ state: { phase: 'uninitialized' }, result: { action: 'none' } });
    });

    it('drops an abandoned move when the inset reverts under stale reports (f-5)', () => {
        let state = settledAt(at(0));
        const grow = frame(state, at(8), { ...synced(at(8)), toolbarBottom: 74 });
        expect(grow.result).toEqual({ action: 'retry' });
        state = onInsetViewChanged(grow.state, at(8));
        expect(state).toMatchObject({ phase: 'transition', movedDuring: at(8) });

        const revert = frame(state, at(0), { ...synced(at(8)), toolbarBottom: 74 });
        expect(revert).toEqual({ state: settledAt(at(0)), result: { action: 'none' } });

        const later = frame(onInsetSignal(revert.state), at(34));
        expect(later.result).toEqual({ action: 'pin', baseline: at(0), baselineObscuredBottom: 122 });
    });

    it('pins after a same-target transient revert', () => {
        let state = frame(settledAt(at(0)), at(34), stale).state;
        state = onInsetViewChanged(state, at(34));
        state = frame(state, at(0), stale).state;
        expect(state.phase).toBe('settled');
        expect(frame(state, at(34)).result.action).toBe('pin');
    });

    it('lets reader input during a multi-step growth win', () => {
        let state = frame(settledAt(at(0)), at(17), stale).state;
        state = onInsetViewChanged(state, at(17));
        const done = frame(state, at(34));
        expect(done.result).toEqual({ action: 'none' });
        expect(done.state).toEqual(settledAt(at(34)));
    });

    it('settles directly when the view returns to the baseline', () => {
        const state = frame(settledAt(at(0)), at(34), stale).state;
        expect(onInsetViewChanged(state, at(0))).toEqual(settledAt(at(0)));
    });

    it('scopes a move kept through dormant to its own geometry', () => {
        let state = frame(settledAt(at(0)), at(17), stale).state;
        state = onInsetViewChanged(state, at(17));
        state = frame(state, at(17), stale).state;
        state = frame(state, at(17), stale).state;
        expect(state).toMatchObject({ phase: 'dormant', movedDuring: at(17) });

        expect(frame(onInsetSignal(state), at(34)).result.action).toBe('pin');
        expect(frame(onInsetSignal(state), at(17)).result.action).toBe('none');
    });

    it('pins against the previous baselineObscuredBottom and stores the current one', () => {
        const state = settledAt(at(0), 122);
        expect(state).toEqual({ phase: 'settled', baseline: at(0), baselineObscuredBottom: 122 });
        const grown = frame(state, at(34), synced(at(34)), 130);
        expect(grown.result).toEqual({ action: 'pin', baseline: at(0), baselineObscuredBottom: 122 });
        expect(grown.state).toEqual({ phase: 'settled', baseline: at(34), baselineObscuredBottom: 130 });
    });

    it('does not pin an inset change without a toolbar', () => {
        const state = settledAt(at(0, { toolbar: null }));
        expect(frame(state, at(34, { toolbar: null })).result).toEqual({ action: 'none' });
    });
});

describe('insetSettle retry budget', () => {
    it('allows one retry frame', () => {
        expect(MAX_RETRY_FRAMES).toBe(1);
    });

    it('goes dormant once the retry runs out and then ignores frames', () => {
        const first = frame(settledAt(at(0)), at(34), stale);
        expect(first.result).toEqual({ action: 'retry' });
        const second = frame(first.state, at(34), stale);
        expect(second.result).toEqual({ action: 'none' });
        expect(second.state).toEqual({
            phase: 'dormant',
            baseline: at(0),
            baselineObscuredBottom: 122,
            movedDuring: null,
        });
        const idle = frame(second.state, at(34), stale);
        expect(idle).toEqual({ state: second.state, result: { action: 'none' } });
    });

    it('resets the budget on a signal, in transition or dormant', () => {
        const spent = frame(settledAt(at(0)), at(34), stale).state;
        expect(frame(onInsetSignal(spent), at(34), stale).result).toEqual({ action: 'retry' });

        const dormant = frame(spent, at(34), stale).state;
        expect(dormant.phase).toBe('dormant');
        expect(frame(onInsetSignal(dormant), at(34), stale).result).toEqual({ action: 'retry' });
    });

    it('goes dormant with no retry on a dock-only change when core reports are synced (f-6)', () => {
        const before = at(0, { docks: new Map([[notice, 56]]) });
        const after = at(0, { docks: new Map([[notice, 84]]) });
        const unpublished = { ...synced(after), docksPublished: false };

        const idle = frame(settledAt(before), after, unpublished);
        expect(idle.result).toEqual({ action: 'none' });
        expect(idle.state.phase).toBe('dormant');

        const moved = onInsetViewChanged(settledAt(before), after);
        expect(frame(moved, after, unpublished).result).toEqual({ action: 'retry' });

        const insetOnly = at(34, { docks: new Map([[notice, 56]]) });
        expect(frame(settledAt(before), insetOnly, { ...synced(insetOnly), docksPublished: false }).result).toEqual({
            action: 'retry',
        });
    });

    it('treats sub-pixel dock growth as a change', () => {
        const before = at(0, { docks: new Map([[notice, 56]]) });
        const after = at(0, { docks: new Map([[notice, 56.4]]) });
        const result = frame(settledAt(before), after, { ...synced(after), docksPublished: false });
        expect(result.state.phase).toBe('dormant');
    });
});
