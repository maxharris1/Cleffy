import { useCallback, useSyncExternalStore } from 'react';

const docks = new Map<Element, number>();
const listeners = new Set<() => void>();
let height = 0;

const publish = () => {
    height = docks.size === 0 ? 0 : Math.max(...docks.values());
    const root = document.documentElement.style;
    if (docks.size === 0) {
        root.removeProperty('--viewer-bottom-dock');
    } else {
        root.setProperty('--viewer-bottom-dock', `${height}px`);
    }
    listeners.forEach((listener) => listener());
};

export const subscribeBottomDocks = (listener: () => void) => {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
};

/** The tallest mounted dock's height: what --viewer-bottom-dock raises the phone pager and zoom row by. */
const bottomDockHeight = () => height;

const measured = (element: Element) => Math.round(element.getBoundingClientRect().height);

export const liveBottomDocks = (): ReadonlyMap<Element, number> =>
    new Map([...docks.keys()].map((element) => [element, element.getBoundingClientRect().height]));

/** Whether every mounted dock is still the height it last published: false while a resize waits on its observer. */
export const bottomDocksPublished = () => [...docks].every(([element, published]) => measured(element) === published);

export const useBottomDockHeight = () => useSyncExternalStore(subscribeBottomDocks, bottomDockHeight);

export const useBottomDock = () =>
    useCallback((element: HTMLElement | null) => {
        if (!element) {
            return;
        }
        const measure = () => {
            docks.set(element, measured(element));
            publish();
        };
        const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
        observer?.observe(element);
        measure();
        return () => {
            observer?.disconnect();
            docks.delete(element);
            publish();
        };
    }, []);
