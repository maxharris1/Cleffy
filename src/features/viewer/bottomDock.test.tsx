import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest';

import { snapshotBottomDocks, subscribeBottomDocks, useBottomDock } from '@/features/viewer/bottomDock';

const Dock = ({ height }: { height: number }) => <div ref={useBottomDock()} data-height={height} />;

const published = () => document.documentElement.style.getPropertyValue('--viewer-bottom-dock');

beforeEach(() => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
        const height = Number(this.dataset['height'] ?? 0);
        return { top: 0, bottom: height, height } as DOMRect;
    });
});

afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

describe('useBottomDock', () => {
    it('publishes the dock’s height as --viewer-bottom-dock', () => {
        render(<Dock height={72} />);
        expect(published()).toBe('72px');
    });

    it('publishes the tallest of two docks, and the other once the tallest goes', () => {
        const { rerender } = render(
            <>
                <Dock key="short" height={48} />
                <Dock key="tall" height={120} />
            </>,
        );
        expect(published()).toBe('120px');

        rerender(
            <>
                <Dock key="short" height={48} />
            </>,
        );
        expect(published()).toBe('48px');
    });

    it('removes the property once no dock is mounted', () => {
        const { unmount } = render(<Dock height={72} />);
        unmount();
        expect(published()).toBe('');
    });
});

let observed: { target: Element; options: unknown; deliver: () => void }[];

const stubResizeObserver = () => {
    observed = [];
    vi.stubGlobal(
        'ResizeObserver',
        class {
            constructor(private readonly callback: ResizeObserverCallback) {}
            observe(target: Element, options?: ResizeObserverOptions) {
                observed.push({ target, options, deliver: () => this.callback([], this as unknown as ResizeObserver) });
            }
            disconnect() {}
        },
    );
};

describe('subscribeBottomDocks', () => {
    beforeEach(stubResizeObserver);

    it('calls the listener on mount, on a resize delivery and on unmount, and not after unsubscribing', () => {
        const listener = vi.fn();
        const unsubscribe = subscribeBottomDocks(listener);

        const { unmount } = render(<Dock height={72} />);
        expect(listener).toHaveBeenCalledTimes(1);

        act(() => observed[0]!.deliver());
        expect(listener).toHaveBeenCalledTimes(2);

        unmount();
        expect(listener).toHaveBeenCalledTimes(3);

        unsubscribe();
        render(<Dock height={72} />);
        expect(listener).toHaveBeenCalledTimes(3);
    });

    it('returns a void cleanup that a React effect can return as is', () => {
        const unsubscribe = subscribeBottomDocks(() => {});
        expectTypeOf(unsubscribe).toEqualTypeOf<() => void>();
        expect(unsubscribe()).toBeUndefined();
    });

    it('observes each dock with the default box options', () => {
        const { container } = render(<Dock height={72} />);
        expect(observed).toHaveLength(1);
        expect(observed[0]!.target).toBe(container.firstChild);
        expect(observed[0]!.options).toBeUndefined();
    });
});

describe('snapshotBottomDocks', () => {
    beforeEach(stubResizeObserver);

    it('reads each dock’s raw height once and reports them published', () => {
        const { container } = render(
            <>
                <Dock height={72.4} />
                <Dock height={30} />
            </>,
        );
        const [first, second] = Array.from(container.children);
        const rect = vi.mocked(HTMLElement.prototype.getBoundingClientRect);
        rect.mockClear();

        const snapshot = snapshotBottomDocks();

        expect(snapshot.published).toBe(true);
        expect(snapshot.live.get(first!)).toBe(72.4);
        expect(snapshot.live.get(second!)).toBe(30);
        expect(rect).toHaveBeenCalledTimes(2);
        expect(rect.mock.contexts).toEqual(expect.arrayContaining([first, second]));
    });

    it('reports unpublished when a dock resizes before its observer delivers', () => {
        const { container } = render(<Dock height={56} />);
        const dock = container.firstChild as HTMLElement;

        dock.dataset['height'] = '84';
        expect(snapshotBottomDocks()).toEqual({ live: new Map([[dock, 84]]), published: false });

        act(() => observed[0]!.deliver());
        expect(snapshotBottomDocks()).toEqual({ live: new Map([[dock, 84]]), published: true });
    });
});
