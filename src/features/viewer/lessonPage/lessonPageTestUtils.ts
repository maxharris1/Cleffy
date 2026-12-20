import { act } from '@testing-library/react';
import { vi } from 'vitest';

import type { InkProgressMsg } from '@/sync/wire';

const VIEWPORT = { width: 800, height: 600 };

export const mockPageViewport = () => {
    vi.stubGlobal(
        'ResizeObserver',
        class {
            constructor(private readonly callback: () => void) {}
            observe() {
                this.callback();
            }
            unobserve() {}
            disconnect() {}
        },
    );
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(() => VIEWPORT.width);
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(() => VIEWPORT.height);
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
        return this.hasAttribute('data-lesson-page-surface')
            ? DOMRect.fromRect({ x: 0, y: 0, ...VIEWPORT })
            : DOMRect.fromRect({ x: 0, y: 0, width: 0, height: 0 });
    });
};

export const pen = (type: string, x: number, y: number) =>
    act(() => {
        document
            .querySelector('[data-lesson-page-surface]')!
            .dispatchEvent(
                new PointerEvent(type, { pointerId: 3, pointerType: 'pen', clientX: x, clientY: y, bubbles: true }),
            );
    });

export const drawStroke = () => {
    pen('pointerdown', 350, 200);
    for (const x of [370, 390, 410, 430]) {
        pen('pointermove', x, 220);
    }
    pen('pointerup', 430, 220);
};

export const teacherStroke = (lessonPageId: string): InkProgressMsg => ({
    strokeId: 's1',
    userId: 'teacher-1',
    lessonPageId,
    page: 0,
    kind: 'stroke',
    color: '#2563eb',
    w: 0.005,
    pts: [0.1, 0.1, 0.5, 0.5, 0.3, 0.5],
});
