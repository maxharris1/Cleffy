import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useRightDock } from '@/features/call/rightDock';

const Dock = ({ width, gap }: { width: number; gap?: number }) => <div ref={useRightDock(gap)} data-width={width} />;
const published = () => document.documentElement.style.getPropertyValue('--viewer-right-dock');

beforeEach(() => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
        return DOMRect.fromRect({ width: Number(this.dataset['width']) });
    });
});

afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

describe('useRightDock', () => {
    it('publishes the measured width plus the gap, follows resizes and clears the inset on unmount', () => {
        let resize: () => void;
        vi.stubGlobal(
            'ResizeObserver',
            class {
                constructor(callback: () => void) {
                    resize = callback;
                }
                observe() {}
                disconnect() {}
            },
        );
        expect(published()).toBe('');
        const { rerender, unmount } = render(<Dock width={320} />);
        expect(published()).toBe('336px');

        rerender(<Dock width={288.6} />);
        act(() => resize());
        expect(published()).toBe('305px');

        unmount();
        expect(published()).toBe('');
    });

    it('reserves the widest inset including custom gaps until that dock detaches', () => {
        const smaller = render(<Dock width={304} gap={4} />);
        const larger = render(<Dock width={300} gap={24} />);
        expect(published()).toBe('324px');
        larger.unmount();
        expect(published()).toBe('308px');
        smaller.unmount();
        expect(published()).toBe('');
    });
});
