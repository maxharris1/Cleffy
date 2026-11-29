import '@/index.css';

import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router';

import { AccountMenu } from '@/features/library/LibraryShell';

createRoot(document.getElementById('root')!).render(
    <MemoryRouter initialEntries={['/library']}>
        <header className="flex h-16 items-center justify-end bg-ink px-4">
            <AccountMenu userLabel="Ada Teacher" userEmail="ada@example.org" tier="teacher" onSignOut={() => {}} />
        </header>
    </MemoryRouter>,
);
