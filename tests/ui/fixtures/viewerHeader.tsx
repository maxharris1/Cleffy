import '@/index.css';

import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router';

import { ShareExportMenu } from '@/features/export/ShareExportMenu';
import { ImportScanButton } from '@/features/import/ImportScanButton';
import type { ScoreCopy } from '@/features/roster/copyIndex';
import { CopySwitcherMenu } from '@/features/roster/CopySwitcherMenu';
import { LessonHistoryButton } from '@/features/viewer/history/LessonHistoryButton';
import { PlayAlongButton } from '@/features/viewer/PlayAlongButton';
import { LinkViewerCount, PresenceBar } from '@/features/viewer/presence/PresenceBar';
import { ScoreSourceButton } from '@/features/viewer/ScoreSourceButton';
import { StandModeButton } from '@/features/viewer/stand/StandOverlay';
import { ViewerHeader } from '@/features/viewer/ViewerHeader';
import { SyncDot } from '@/features/viewer/ViewerPage';
import type { DocumentRow } from '@/types/database';
import type { AnnotationStore } from '@/sync/annotationStore';
import type { PresencePeer } from '@/sync/wire';
import { Badge } from '@/ui/Badge';
import { Button } from '@/ui/Button';
import { buttonClassName } from '@/ui/classNames';
import { INK_TEXT_ACTION } from '@/ui/onInk';

const params = new URLSearchParams(location.search);
const names = params.getAll('name');
const count = Number(params.get('count'));
const source = params.get('source') === '1';
const optional = params.get('optional') === '1';
const readOnlySeat = params.get('readOnlySeat') === '1';
const smartImport = params.get('smartImport') === '1';
const copyKind = params.get('copy');
const sync = (params.get('sync') ?? (optional ? 'error' : 'synced')) as Parameters<typeof SyncDot>[0]['status'];

const peers: PresencePeer[] = Array.from({ length: count }, (_, i) => ({
    userId: `peer-${i}`,
    name: names[i] ?? `Person Number ${String(i).padStart(2, '0')} Here`,
    color: '#c2410c',
    page: i,
    isAnonymous: false,
    ...(optional && i >= count - 4 ? { via: 'link' as const } : {}),
}));

const leo: ScoreCopy = {
    id: 'c-leo',
    originalId: 'doc-1',
    kind: 'student',
    members: [{ studentUserId: 'u-leo', rosterId: 'r-leo', name: 'Leo Park' }],
};
const pair: ScoreCopy = {
    id: 'c-pair',
    originalId: 'doc-1',
    kind: 'group',
    members: [
        { studentUserId: 'u-ana', rosterId: 'r-ana', name: 'Ana Ruiz' },
        { studentUserId: 'u-dev', rosterId: 'r-dev', name: 'Dev Patel' },
    ],
};
const openCopy = { original: 'doc-1', student: leo.id, group: pair.id }[copyKind ?? ''];

const doc = {
    id: 'doc-1',
    title: params.get('title') ?? 'Sonata in C — Allegro',
    source_url: source ? 'https://imslp.org/wiki/File:Example.pdf' : null,
    source_filename: null,
    source_license: source ? 'Public Domain' : null,
    source_attribution: null,
} as unknown as DocumentRow;

createRoot(document.getElementById('root')!).render(
    <MemoryRouter>
        <ViewerHeader
            backTo="/"
            backLabel="Back to library"
            title={doc.title}
            copy={
                openCopy ? (
                    <CopySwitcherMenu title={doc.title} current={openCopy} originalId={doc.id} copies={[leo, pair]} />
                ) : null
            }
            primary={
                <Button variant="inkPrimary" size="sm" className="lg:rounded-xl lg:px-[18px] lg:text-[15px]">
                    Share
                </Button>
            }
        >
            <StandModeButton />
            <PresenceBar peers={peers} selfUserId="me" />
            {optional ? <LinkViewerCount peers={peers} /> : null}
            <SyncDot status={sync} />
            {readOnlySeat ? (
                <span title="View only — your Academy seat is read-only">
                    <Badge tone="ink">view only</Badge>
                </span>
            ) : null}
            {smartImport ? (
                <ImportScanButton
                    store={{} as AnnotationStore}
                    docId={doc.id}
                    bytes={new ArrayBuffer(0)}
                    classify={null}
                    includeBornDigital
                    clean={null}
                />
            ) : null}
            <LessonHistoryButton store={{} as AnnotationStore} canRestore={!readOnlySeat} />
            <button type="button" className={buttonClassName('inkGhost', 'sm', INK_TEXT_ACTION)}>
                Notes
            </button>
            {optional ? <PlayAlongButton open={false} analyzing={false} onToggle={() => {}} /> : null}
            <ScoreSourceButton doc={doc} />
            <ShareExportMenu docId={doc.id} doc={doc} role="owner" title={doc.title} />
        </ViewerHeader>
    </MemoryRouter>,
);
