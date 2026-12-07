// @vitest-environment jsdom
import { fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ImslpScoreCard, PREFETCH_HOVER_MS } from '@/features/imslp/ImslpScoreCard';

describe('ImslpScoreCard hover prefetch dwell', () => {
    beforeEach(() => {
        vi.useFakeTimers();
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it('waits 250 ms before firing onPrefetch and cancels if pointer leaves early', () => {
        expect(PREFETCH_HOVER_MS).toBe(250);

        const onPrefetch = vi.fn();
        const { getByRole } = render(
            <ul>
                <ImslpScoreCard
                    index={0}
                    coverTitle="Für Elise"
                    coverComposer="Beethoven"
                    title="Für Elise"
                    disabled={false}
                    onClick={() => undefined}
                    onPrefetch={onPrefetch}
                />
            </ul>,
        );

        const button = getByRole('button');
        fireEvent.pointerEnter(button);
        vi.advanceTimersByTime(200);
        fireEvent.pointerLeave(button);
        vi.advanceTimersByTime(200);
        expect(onPrefetch).not.toHaveBeenCalled();

        fireEvent.pointerEnter(button);
        vi.advanceTimersByTime(249);
        expect(onPrefetch).not.toHaveBeenCalled();
        vi.advanceTimersByTime(1);
        expect(onPrefetch).toHaveBeenCalledTimes(1);
    });
});
