import { useCallback, useEffect, useRef, useState } from 'react';

/**
 * A value that shows for `ms` and then clears itself — "Copied!" on a button.
 * One timer, held in a ref: flashing again restarts it (a second copy within
 * the window no longer has the first copy's timer clear the label early), and
 * unmounting cancels it (no state update on a closed dialog). `clear` drops
 * the value early, such as when a later copy fails.
 */
export const useFlash = <T>(ms: number): [T | null, (value: T) => void, () => void] => {
    const [value, setValue] = useState<T | null>(null);
    const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

    const flash = useCallback(
        (next: T) => {
            if (timer.current !== null) {
                clearTimeout(timer.current);
            }
            setValue(next);
            timer.current = setTimeout(() => {
                timer.current = null;
                setValue(null);
            }, ms);
        },
        [ms],
    );

    const clear = useCallback(() => {
        if (timer.current !== null) {
            clearTimeout(timer.current);
            timer.current = null;
        }
        setValue(null);
    }, []);

    useEffect(
        () => () => {
            if (timer.current !== null) {
                clearTimeout(timer.current);
            }
        },
        [],
    );

    return [value, flash, clear];
};
