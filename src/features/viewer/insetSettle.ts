export const MAX_RETRY_FRAMES = 1;

const SAME_PX = 0.01;

export type EdgeSnapshot = {
    inset: number;
    toolbar: { height: number; aboveInset: number; covered: number } | null;
    docks: ReadonlyMap<object, number>;
    width: number;
    height: number;
};

export type ReportedEdges = {
    inset: number;
    toolbarBottom: number;
    width: number;
    height: number;
    docksPublished: boolean;
};

type Baseline = { baseline: EdgeSnapshot; baselineObscuredBottom: number };

export type InsetSettleState =
    | { phase: 'uninitialized' }
    | ({ phase: 'settled' } & Baseline)
    | ({
          phase: 'transition';
          movedDuring: EdgeSnapshot | null;
          fromDormant: boolean;
          retriesLeft: number;
      } & Baseline)
    | ({ phase: 'dormant'; movedDuring: EdgeSnapshot | null } & Baseline);

export type InsetFrameAction = { action: 'none' } | { action: 'retry' } | ({ action: 'pin' } & Baseline);

type TransitionState = Extract<InsetSettleState, { phase: 'transition' }>;

const near = (a: number, b: number) => Math.abs(a - b) <= SAME_PX;

const sameBesideInset = (from: EdgeSnapshot, to: EdgeSnapshot) => {
    if ((from.toolbar === null) !== (to.toolbar === null)) {
        return false;
    }
    if (
        from.toolbar &&
        to.toolbar &&
        !(near(from.toolbar.height, to.toolbar.height) && near(from.toolbar.aboveInset, to.toolbar.aboveInset))
    ) {
        return false;
    }
    if (!near(from.width, to.width) || !near(from.height, to.height) || from.docks.size !== to.docks.size) {
        return false;
    }
    for (const [key, height] of from.docks) {
        const other = to.docks.get(key);
        if (other === undefined || !near(height, other)) {
            return false;
        }
    }
    return true;
};

const onlyInsetMoved = (from: EdgeSnapshot, to: EdgeSnapshot) =>
    from.inset !== to.inset && from.toolbar !== null && to.toolbar !== null && sameBesideInset(from, to);

const sameEdges = (from: EdgeSnapshot, to: EdgeSnapshot) => from.inset === to.inset && sameBesideInset(from, to);

const coreReportsSynced = (live: EdgeSnapshot, reported: ReportedEdges) =>
    live.inset === reported.inset &&
    live.width === reported.width &&
    live.height === reported.height &&
    (live.toolbar ? Math.round(live.toolbar.covered) : 0) === reported.toolbarBottom;

const reportsSynced = (live: EdgeSnapshot, reported: ReportedEdges) =>
    coreReportsSynced(live, reported) && reported.docksPublished;

export const onInsetSignal = (state: InsetSettleState): InsetSettleState => {
    switch (state.phase) {
        case 'uninitialized':
        case 'settled':
            return state;
        case 'transition':
            return { ...state, retriesLeft: MAX_RETRY_FRAMES };
        case 'dormant':
            return {
                phase: 'transition',
                baseline: state.baseline,
                baselineObscuredBottom: state.baselineObscuredBottom,
                movedDuring: state.movedDuring,
                fromDormant: true,
                retriesLeft: MAX_RETRY_FRAMES,
            };
    }
};

export const onInsetViewChanged = (state: InsetSettleState, live: EdgeSnapshot): InsetSettleState => {
    if (state.phase === 'uninitialized') {
        return state;
    }
    const { baseline, baselineObscuredBottom } = state;
    if (sameEdges(baseline, live)) {
        return { phase: 'settled', baseline, baselineObscuredBottom };
    }
    return {
        phase: 'transition',
        baseline,
        baselineObscuredBottom,
        movedDuring: live,
        fromDormant: false,
        retriesLeft: MAX_RETRY_FRAMES,
    };
};

const NONE: InsetFrameAction = { action: 'none' };

const onTransitionFrame = (
    state: TransitionState,
    live: EdgeSnapshot,
    reported: ReportedEdges,
    currentObscuredBottom: number,
): { state: InsetSettleState; result: InsetFrameAction } => {
    const { baseline, baselineObscuredBottom, movedDuring, fromDormant } = state;
    if (sameEdges(baseline, live)) {
        return { state: { phase: 'settled', baseline, baselineObscuredBottom }, result: NONE };
    }
    if (reportsSynced(live, reported)) {
        const blockedByMove = movedDuring !== null && (!fromDormant || sameEdges(movedDuring, live));
        const shouldPin = onlyInsetMoved(baseline, live) && !blockedByMove;
        return {
            state: { phase: 'settled', baseline: live, baselineObscuredBottom: currentObscuredBottom },
            result: shouldPin ? { action: 'pin', baseline, baselineObscuredBottom } : NONE,
        };
    }
    if (movedDuring === null && !onlyInsetMoved(baseline, live) && coreReportsSynced(live, reported)) {
        return { state: { phase: 'dormant', baseline, baselineObscuredBottom, movedDuring: null }, result: NONE };
    }
    if (state.retriesLeft > 0) {
        return { state: { ...state, retriesLeft: state.retriesLeft - 1 }, result: { action: 'retry' } };
    }
    return { state: { phase: 'dormant', baseline, baselineObscuredBottom, movedDuring }, result: NONE };
};

export const onInsetFrame = (
    state: InsetSettleState,
    live: EdgeSnapshot,
    reported: ReportedEdges,
    currentObscuredBottom: number,
): { state: InsetSettleState; result: InsetFrameAction } => {
    switch (state.phase) {
        case 'uninitialized':
            return {
                state: reportsSynced(live, reported)
                    ? { phase: 'settled', baseline: live, baselineObscuredBottom: currentObscuredBottom }
                    : state,
                result: NONE,
            };
        case 'settled':
            if (sameEdges(state.baseline, live)) {
                return { state, result: NONE };
            }
            return onTransitionFrame(
                {
                    phase: 'transition',
                    baseline: state.baseline,
                    baselineObscuredBottom: state.baselineObscuredBottom,
                    movedDuring: null,
                    fromDormant: false,
                    retriesLeft: MAX_RETRY_FRAMES,
                },
                live,
                reported,
                currentObscuredBottom,
            );
        case 'dormant':
            return { state, result: NONE };
        case 'transition':
            return onTransitionFrame(state, live, reported, currentObscuredBottom);
    }
};
