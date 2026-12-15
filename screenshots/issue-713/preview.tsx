import 'fake-indexeddb/auto';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, Routes, Route } from 'react-router';
import { LibraryShell } from '@/features/library/LibraryShell';
import { RosterPage } from '@/features/roster/RosterPage';
import '@/index.css';

createRoot(document.getElementById('root')!).render(
    <MemoryRouter initialEntries={['/students']}>
        <Routes>
            <Route element={<LibraryShell />}>
                <Route path="/students" element={<RosterPage />} />
            </Route>
        </Routes>
    </MemoryRouter>,
);
