import { useCallback, useSyncExternalStore } from 'react';

export const RIGHT_DOCK_GAP = 16;

const docks = new Map<Element, number>();
const listeners = new Set<() => void>();
let width = 0;

const publish = () => {
    width = docks.size === 0 ? 0 : Math.max(...docks.values());
    const root = document.documentElement.style;
    if (docks.size === 0) {
        root.removeProperty('--viewer-right-dock');
    } else {
        root.setProperty('--viewer-right-dock', `${width}px`);
    }
    listeners.forEach((listener) => listener());
};

export const subscribeRightDocks = (listener: () => void) => {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
};

export const useRightDockWidth = () => useSyncExternalStore(subscribeRightDocks, () => width);

export const useRightDock = (gap = RIGHT_DOCK_GAP) =>
    useCallback(
        (element: HTMLElement | null) => {
            if (!element) {
                return;
            }
            const measure = () => {
                docks.set(element, Math.round(element.getBoundingClientRect().width) + gap);
                publish();
            };
            const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
            observer?.observe(element, { box: 'border-box' });
            measure();
            return () => {
                observer?.disconnect();
                docks.delete(element);
                publish();
            };
        },
        [gap],
    );
