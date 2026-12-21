import { useSyncExternalStore } from 'react';

let surface: HTMLElement | null = null;
const listeners = new Set<() => void>();

const publish = (next: HTMLElement | null) => {
    surface = next;
    listeners.forEach((listener) => listener());
};

const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
};

export const registerCallSurface = (element: HTMLElement | null) => {
    if (!element) {
        return;
    }
    publish(element);
    return () => {
        if (surface === element) {
            publish(null);
        }
    };
};

export const useCallSurface = () => useSyncExternalStore(subscribe, () => surface);
