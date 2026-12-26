import { useEffect, useLayoutEffect, useRef, useState } from 'react';

import { canDrawOnPage } from '@/features/notes/lessonAccess';
import { LessonPageSettings } from '@/features/notes/LessonPageSettings';
import { todayIsoDate } from '@/features/notes/notesService';
import { InkSaveFailedNotice } from '@/features/viewer/InkSaveFailedNotice';
import {
    pageChips,
    pageHeader,
    studentPageLine,
    teacherWriting,
    watchingLine,
} from '@/features/viewer/lessonPage/lessonPageLabels';
import { LessonPageSurface } from '@/features/viewer/lessonPage/LessonPageSurface';
import { useLessonPage, type LessonPageState } from '@/features/viewer/lessonPage/useLessonPage';
import { useLessonPageStore } from '@/features/viewer/lessonPage/useLessonPageStore';
import { useViewerBackend, type ViewerSyncHandle } from '@/features/viewer/ViewerBackendContext';
import type { PresencePeer } from '@/sync/wire';
import type { LessonPageRow, MemberRole } from '@/types/database';
import { Badge } from '@/ui/Badge';
import { Button } from '@/ui/Button';
import { CloseButton } from '@/ui/CloseButton';
import { ErrorText } from '@/ui/ErrorText';
import { SkeletonBlock } from '@/ui/Skeleton';
import { toast } from '@/ui/toast';

export interface LessonPagePaneProps {
    documentId: string;
    /** The open page; the parent owns it, so Add page opens the new one through onOpenPage. */
    lessonPageId: string;
    onOpenPage: (id: string) => void;
    onClose: () => void;
    handle: ViewerSyncHandle | null;
    peers: PresencePeer[];
    authorId: string | null;
    /** Document role, used alongside page.student_can_draw to match server write RLS. */
    role?: MemberRole | null;
    /** Score-level write lock (archived score, read-only Academy seat, or provisional open). */
    readOnly?: boolean;
    refreshKey?: number;
    onUnavailable?: () => void;
    onPageLoaded?: (page: LessonPageRow | null) => void;
}

const PAGE_BOX = 'relative aspect-[8.5/11] w-full max-w-[min(520px,calc((100dvh-17rem)*8.5/11))]';

type OpenPageProps = Omit<LessonPagePaneProps, 'documentId' | 'lessonPageId'> &
    Extract<LessonPageState, { status: 'ready' }> & { isCurrent: () => boolean };

const OpenPage = ({
    page,
    dayPages,
    recipients,
    addPage,
    updatePage,
    deletePage,
    isCurrent,
    onOpenPage,
    onClose,
    handle,
    peers,
    authorId,
    role = 'owner',
    readOnly = false,
}: OpenPageProps) => {
    const { db } = useViewerBackend();
    const [settingsForPageId, setSettingsForPageId] = useState<string | null>(null);
    const store = useLessonPageStore(page, authorId);
    const [adding, setAdding] = useState(false);
    const owner = role === 'owner';
    const watching = owner ? watchingLine(recipients, peers) : null;
    const canDraw = canDrawOnPage(page, role, authorId, readOnly);
    const canAddPage = owner && canDraw;

    const add = async () => {
        setAdding(true);
        try {
            const added = await addPage();
            if (isCurrent()) {
                onOpenPage(added.id);
            }
        } catch (err) {
            toast.error(err instanceof Error ? err.message : 'Could not add that page.');
        } finally {
            setAdding(false);
        }
    };

    const remove = async () => {
        await deletePage();
        if (isCurrent()) {
            onClose();
        }
        await Promise.allSettled([
            ...store.liveAnnotations().map(({ id }) => store.discardLocal(id)),
            db.annotations.where('lessonPageId').equals(page.id).delete(),
            db.ops
                .where('docId')
                .equals(page.document_id)
                .filter((op) => op.annotation.lessonPageId === page.id)
                .delete(),
        ]);
    };

    return (
        <>
            {owner ? (
                <div className="flex min-h-9 flex-wrap items-center gap-2 self-stretch">
                    <p className="m-0 flex-auto text-[13px] font-semibold text-ink max-sm:order-first">
                        {pageHeader(page, dayPages, todayIsoDate())}
                    </p>
                    {pageChips(page, recipients).map((chip) => (
                        <Badge key={chip.text} tone={chip.tone}>
                            {chip.text}
                        </Badge>
                    ))}
                    {!readOnly ? (
                        <Button
                            variant="accentGhost"
                            size="sm"
                            className="min-h-9! px-2.5! text-[13px]! pointer-coarse:hit-44"
                            onClick={() => setSettingsForPageId(page.id)}
                        >
                            Page settings
                        </Button>
                    ) : null}
                    <CloseButton
                        label="Close lesson page"
                        className="size-7.5 text-ink-muted hover:bg-ink/5 max-sm:order-first"
                        onClick={onClose}
                    />
                </div>
            ) : (
                <div className="flex items-center gap-2 self-stretch">
                    <p className="m-0 flex-auto text-[13px] leading-tight text-ink-muted">
                        {studentPageLine(page, todayIsoDate(), teacherWriting(peers, page, authorId))}
                    </p>
                    <CloseButton
                        label="Close lesson page"
                        className="size-7.5 text-ink-muted hover:bg-ink/5 max-sm:hidden"
                        onClick={onClose}
                    />
                </div>
            )}
            {owner && !readOnly && settingsForPageId === page.id ? (
                <LessonPageSettings
                    page={page}
                    recipients={recipients}
                    onSave={updatePage}
                    onDelete={remove}
                    onClose={() => setSettingsForPageId(null)}
                />
            ) : null}
            <InkSaveFailedNotice store={store} />
            <div
                className={`${PAGE_BOX} bg-white ${!owner && !canDraw ? 'max-sm:grow' : ''} ${
                    canDraw
                        ? 'shadow-[0_0_0_2px_var(--color-accent),0_20px_40px_-24px_rgba(28,25,23,0.5)]'
                        : 'shadow-[0_0_0_1px_rgba(28,25,23,0.12),0_20px_40px_-24px_rgba(28,25,23,0.5)]'
                }`}
            >
                <LessonPageSurface
                    key={page.id}
                    page={page}
                    store={store}
                    handle={handle}
                    readOnly={!canDraw}
                    remoteCursorLabel={owner ? undefined : 'Teacher'}
                />
                {canDraw ? (
                    <span className="pointer-events-none absolute -top-3 right-4 rounded-full bg-accent px-2.5 py-0.5 text-xs font-bold text-white">
                        Drawing here
                    </span>
                ) : null}
                {watching ? (
                    <span className="pointer-events-none absolute bottom-4 right-4 rounded-full bg-white px-2.5 py-1 text-xs font-semibold text-done ring-1 ring-ink/15">
                        {watching}
                    </span>
                ) : null}
            </div>
            {!owner && !canDraw ? (
                <p className="m-0 max-w-[520px] text-center text-[13px] leading-[1.4] text-ink-muted">
                    Only your teacher can draw on this page. It stays in your Notes after the lesson.
                </p>
            ) : null}
            {canAddPage ? (
                <Button
                    variant="ghost"
                    className="border-dashed border-ink/25! text-ink-soft"
                    disabled={adding}
                    onClick={() => void add()}
                >
                    + Add page
                </Button>
            ) : null}
        </>
    );
};

export const LessonPagePane = ({
    documentId,
    lessonPageId,
    refreshKey,
    onUnavailable,
    onPageLoaded,
    ...rest
}: LessonPagePaneProps) => {
    const openPageId = useRef<string | null>(lessonPageId);
    useLayoutEffect(() => {
        openPageId.current = lessonPageId;
        return () => {
            openPageId.current = null;
        };
    }, [lessonPageId]);
    const state = useLessonPage(documentId, lessonPageId, rest.role, { authorId: rest.authorId, refreshKey });
    const page = state.status === 'ready' ? state.page : null;
    useLayoutEffect(() => {
        if (page) {
            onPageLoaded?.(page);
            return () => onPageLoaded?.(null);
        }
    }, [onPageLoaded, page]);
    useEffect(() => {
        if (state.status === 'unavailable') {
            onUnavailable?.();
        }
    }, [onUnavailable, state.status]);
    if (state.status === 'unavailable') {
        return null;
    }
    return (
        <section aria-label="Lesson page" className="flex min-h-0 min-w-0 flex-1 flex-col items-center gap-2.5">
            {state.status === 'loading' ? (
                <div className={PAGE_BOX}>
                    <SkeletonBlock className="mx-auto aspect-[8.5/11] h-full max-w-full rounded-none" />
                    <p role="status" className="sr-only">
                        Loading the lesson page
                    </p>
                </div>
            ) : state.status === 'error' ? (
                <div className="flex items-center gap-2 self-stretch">
                    <ErrorText className="flex-auto">{state.message}</ErrorText>
                    <CloseButton label="Close lesson page" onClick={rest.onClose} />
                </div>
            ) : (
                <OpenPage {...rest} {...state} isCurrent={() => openPageId.current === lessonPageId} />
            )}
        </section>
    );
};
