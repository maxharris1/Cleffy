import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useParams } from 'react-router';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';

import type { ScoreCopy } from '@/features/roster/copyIndex';
import { CopySwitcherMenu } from '@/features/roster/CopySwitcherMenu';
import { menuBaseModule } from '@/ui/lazyPrimitives';

beforeAll(async () => {
    await menuBaseModule.load();
});

afterEach(cleanup);

const leo: ScoreCopy = {
    id: 'c-leo',
    originalId: 'orig',
    kind: 'student',
    members: [{ studentUserId: 'u-leo', rosterId: 'r-leo', name: 'Leo Park' }],
};
const group: ScoreCopy = {
    id: 'c-group',
    originalId: 'orig',
    kind: 'group',
    members: [
        { studentUserId: 'u-ana', rosterId: 'r-ana', name: 'Ana Ruiz' },
        { studentUserId: 'u-dev', rosterId: 'r-dev', name: 'Dev Patel' },
    ],
};

const Opened = () => <p>opened {useParams().documentId}</p>;

const renderMenu = (current: string, originalId: string | null = 'orig', copies = [leo, group]) => {
    render(
        <MemoryRouter initialEntries={[`/doc/${current}`]}>
            <Routes>
                <Route
                    path="/doc/:documentId"
                    element={
                        <>
                            <CopySwitcherMenu
                                title="Chopin — Nocturne"
                                current={current}
                                originalId={originalId}
                                copies={copies}
                            />
                            <Opened />
                        </>
                    }
                />
            </Routes>
        </MemoryRouter>,
    );
    return userEvent.setup();
};

const openMenu = async (user: ReturnType<typeof userEvent.setup>) => {
    await user.click(screen.getByRole('button', { name: /^Whose copy/ }));
    return screen.findByRole('menu', { name: 'Switch copy' });
};

describe('CopySwitcherMenu', () => {
    it.each([
        ['orig', 'Original'],
        ['c-leo', 'Leo’s copy'],
        ['c-group', 'Ana + Dev'],
    ])('keeps the %s trigger named while hiding its label below sm', (current, label) => {
        renderMenu(current);
        const trigger = screen.getByRole('button', { name: `Whose copy: ${label}. Switch copy` });
        expect(within(trigger).getByText(label)).toHaveClass('hidden', 'sm:inline');
    });

    it('lists the original, then student and group copies, ticking the open one', async () => {
        const user = renderMenu('c-leo');
        const menu = await openMenu(user);

        expect(menu).toHaveTextContent('Nocturne · whose copy');
        const rows = screen.getAllByRole('menuitem');
        expect(rows.map((row) => row.textContent)).toEqual([
            'OriginalYour clean copy',
            'LPLeo ParkOwn copy',
            '2Ana + DevShared by Ana and Dev',
        ]);
        expect(rows[1]).toHaveAttribute('aria-current', 'true');
        expect(rows[0]).not.toHaveAttribute('aria-current');
    });

    it('tells apart two groups whose members share first names', async () => {
        const twin: ScoreCopy = {
            id: 'c-twin',
            originalId: 'orig',
            kind: 'group',
            members: [
                { studentUserId: 'u-ana-q', rosterId: 'r-ana-q', name: 'Ana Quinn' },
                { studentUserId: 'u-dev-r', rosterId: 'r-dev-r', name: 'Dev Ross' },
            ],
        };
        const user = renderMenu('c-group', 'orig', [leo, group, twin]);
        expect(screen.getByRole('button', { name: 'Whose copy: Ana R. + Dev P.. Switch copy' })).toBeInTheDocument();

        await openMenu(user);

        expect(screen.getAllByRole('menuitem').map((row) => row.textContent)).toEqual([
            'OriginalYour clean copy',
            'LPLeo ParkOwn copy',
            '2Ana R. + Dev P.Shared by Ana Ruiz and Dev Patel',
            '2Ana Q. + Dev R.Shared by Ana Quinn and Dev Ross',
        ]);
    });

    it('opens the chosen copy', async () => {
        const user = renderMenu('orig');
        await openMenu(user);

        await user.click(screen.getByRole('menuitem', { name: /Ana \+ Dev/ }));

        expect(screen.getByText('opened c-group')).toBeInTheDocument();
    });

    it('has no Original row when the original is gone', async () => {
        const user = renderMenu('c-leo', null, [leo]);
        await openMenu(user);

        expect(screen.getAllByRole('menuitem')).toHaveLength(1);
    });
});
