import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { Segmented } from '@/ui/Segmented';
import { ViewToggle } from '@/ui/ViewToggle';

afterEach(cleanup);

const OPTIONS = [
    { value: 'day', label: 'Day' },
    { value: 'week', label: 'Week' },
    { value: 'month', label: 'Month' },
] as const;

const indicator = (container: HTMLElement) =>
    container.querySelector<HTMLElement>('[data-segmented-indicator]') as HTMLElement;

describe('Segmented', () => {
    it('is a named group of toggle buttons with the chosen one pressed', () => {
        render(<Segmented label="Range" value="week" options={OPTIONS} onChange={() => undefined} />);
        expect(screen.getByRole('group', { name: 'Range' })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Week' })).toHaveAttribute('aria-pressed', 'true');
        expect(screen.getByRole('button', { name: 'Day' })).toHaveAttribute('aria-pressed', 'false');
    });

    it('marks a live text segment without changing its accessible name', () => {
        render(
            <Segmented
                label="View"
                value="page"
                options={[{ value: 'page', label: 'Lesson page', dot: true }]}
                onChange={vi.fn()}
            />,
        );
        expect(
            screen.getByRole('button', { name: 'Lesson page' }).querySelector('[data-segmented-dot]'),
        ).toHaveAttribute('aria-hidden', 'true');
    });

    it('slides one segment-wide indicator to the chosen segment', () => {
        const { container, rerender } = render(
            <Segmented label="Range" value="day" options={OPTIONS} onChange={() => undefined} />,
        );
        expect(indicator(container).style.transform).toBe('translateX(calc(0 * (100% + var(--segmented-gap))))');
        expect(indicator(container).style.width).toMatch(/^calc\(/);
        const node = indicator(container);
        rerender(<Segmented label="Range" value="month" options={OPTIONS} onChange={() => undefined} />);
        // The same node moves, so the transition retargets rather than restarts.
        expect(indicator(container)).toBe(node);
        expect(node.style.transform).toBe('translateX(calc(2 * (100% + var(--segmented-gap))))');
    });

    it('animates the slide with a transform transition, and jumps under reduced motion', () => {
        const { container } = render(
            <Segmented label="Range" value="day" options={OPTIONS} onChange={() => undefined} />,
        );
        expect(indicator(container)).toHaveClass('transition-transform', 'motion-reduce:transition-none');
    });

    it('reports the segment picked', async () => {
        const onChange = vi.fn();
        render(<Segmented label="Range" value="day" options={OPTIONS} onChange={onChange} />);
        await userEvent.click(screen.getByRole('button', { name: 'Month' }));
        expect(onChange).toHaveBeenCalledWith('month');
    });

    it('reports nothing when the chosen segment is pressed again', async () => {
        const onChange = vi.fn();
        render(<Segmented label="Range" value="day" options={OPTIONS} onChange={onChange} />);
        await userEvent.click(screen.getByRole('button', { name: 'Day' }));
        expect(onChange).not.toHaveBeenCalled();
    });

    it('names icon segments by their label', () => {
        render(
            <Segmented
                label="View"
                value="grid"
                options={[
                    { value: 'grid', label: 'Grid view', icon: <svg /> },
                    { value: 'list', label: 'List view', icon: <svg /> },
                ]}
                onChange={() => undefined}
            />,
        );
        expect(screen.getByRole('button', { name: 'Grid view' })).toHaveAttribute('title', 'Grid view');
    });
});

describe('Segmented touch targets', () => {
    it.each(['sm', 'md', 'lg'] as const)('every %s key is at least 44px wide on a coarse pointer', (size) => {
        render(
            <Segmented
                label="View"
                value="grid"
                size={size}
                options={[
                    { value: 'grid', label: 'Grid view', icon: <svg /> },
                    { value: 'list', label: 'List' },
                ]}
                onChange={() => undefined}
            />,
        );
        for (const name of ['Grid view', 'List']) {
            expect(screen.getByRole('button', { name })).toHaveClass('touch-ui:min-w-[44px]');
        }
    });

    it('ViewToggle draws its icons at 17px', () => {
        render(<ViewToggle view="grid" onChange={() => undefined} />);
        for (const name of ['Grid view', 'List view']) {
            expect(screen.getByRole('button', { name }).querySelector('svg')).toHaveAttribute('width', '17');
        }
    });
});
