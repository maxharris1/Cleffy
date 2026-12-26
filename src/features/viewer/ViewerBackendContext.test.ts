import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { InkController } from '@/features/viewer/ink/InkController';
import { memberBackend } from '@/features/viewer/ViewerBackendContext';
import type { AnnotationStore } from '@/sync/annotationStore';
import type { AnnotationRow } from '@/types/database';
import type { InkProgressMsg } from '@/sync/wire';

const hoisted = vi.hoisted(() => ({
    channelOpts: null as null | Record<string, (...args: never[]) => void>,
    engine: null as null | { attachPage: ReturnType<typeof vi.fn>; detach: ReturnType<typeof vi.fn> },
    setLessonPage: vi.fn(),
    publisher: { publish: () => undefined },
}));

vi.mock('@/lib/supabase', () => ({ getSupabase: () => ({}) }));
vi.mock('@/sync/db', () => ({ getDb: () => ({}) }));
vi.mock('@/features/viewer/history/snapshotService', () => ({ installSnapshotRetry: () => undefined }));
vi.mock('@/sync/realtimeChannel', () => ({
    fetchRealtimeTopicEpoch: async () => 0,
    DocRealtimeChannel: class {
        publisher = hoisted.publisher;
        constructor(opts: Record<string, (...args: never[]) => void>) {
            hoisted.channelOpts = opts;
        }
        start() {}
        stop() {}
        setLessonPage = hoisted.setLessonPage;
        setPage() {}
    },
}));
vi.mock('@/sync/syncEngine', () => ({
    createSupabaseAnnotationsApi: () => ({}),
    SyncEngine: class {
        constructor() {
            const detach = vi.fn();
            hoisted.engine = { attachPage: vi.fn(() => detach), detach };
            Object.assign(this, { attachPage: hoisted.engine.attachPage });
        }
        start() {}
        stop() {}
        applyServerRow() {
            return Promise.resolve();
        }
        noteGap() {}
        sync() {
            return Promise.resolve();
        }
    },
}));

const fakeInk = () =>
    ({
        applyRemoteInk: vi.fn(),
        remoteInkCommitted: vi.fn(),
        clearRemoteInk: vi.fn(),
        setLivePublisher: vi.fn(),
    }) as unknown as InkController & {
        applyRemoteInk: ReturnType<typeof vi.fn>;
        remoteInkCommitted: ReturnType<typeof vi.fn>;
        clearRemoteInk: ReturnType<typeof vi.fn>;
        setLivePublisher: ReturnType<typeof vi.fn>;
    };

const connect = (canWrite = true) => {
    const scoreInk = fakeInk();
    const handle = memberBackend.connect({
        docId: 'doc-1',
        store: {} as AnnotationStore,
        ink: scoreInk,
        self: { userId: 'u1', name: 'Teacher', color: '#000', page: 0, isAnonymous: false },
        canWrite,
        callbacks: {},
    });
    const channel = hoisted.channelOpts!;
    return {
        handle,
        scoreInk,
        remoteInk: (msg: InkProgressMsg) => (channel.onRemoteInk as (m: InkProgressMsg) => void)(msg),
        dbChange: (row: AnnotationRow) => (channel.onDbChange as (r: AnnotationRow) => void)(row),
        reconnect: () => (channel.onReconnect as () => void)(),
    };
};

const inkMsg = { strokeId: 's1', lessonPageId: 'page-1' } as unknown as InkProgressMsg;
const row = { id: 's1' } as unknown as AnnotationRow;

beforeEach(() => {
    hoisted.channelOpts = null;
    hoisted.engine = null;
});

describe('memberBackend attachPage', () => {
    it('forwards lesson page presence to the score channel', () => {
        const { handle } = connect();
        handle.setLessonPage?.('page-1');
        handle.setLessonPage?.(null);
        expect(hoisted.setLessonPage.mock.calls).toEqual([['page-1'], [null]]);
    });

    it('syncs the page store through the engine and fans remote ink out to the page until detached', () => {
        const { handle, scoreInk, remoteInk, dbChange, reconnect } = connect();
        const pageStore = { lessonPageId: 'page-1' } as AnnotationStore;
        const pageInk = fakeInk();

        const detach = handle.attachPage(pageStore, pageInk);

        expect(hoisted.engine!.attachPage).toHaveBeenCalledWith(pageStore);
        expect(pageInk.setLivePublisher).toHaveBeenCalledWith(hoisted.publisher);
        remoteInk(inkMsg);
        dbChange(row);
        reconnect();
        for (const ink of [scoreInk, pageInk]) {
            expect(ink.applyRemoteInk).toHaveBeenCalledWith(inkMsg);
            expect(ink.remoteInkCommitted).toHaveBeenCalledWith('s1');
            expect(ink.clearRemoteInk).toHaveBeenCalledTimes(1);
        }

        detach();

        expect(hoisted.engine!.detach).toHaveBeenCalledTimes(1);
        expect(pageInk.setLivePublisher).toHaveBeenLastCalledWith(null);
        remoteInk(inkMsg);
        dbChange(row);
        reconnect();
        expect(pageInk.applyRemoteInk).toHaveBeenCalledTimes(1);
        expect(pageInk.remoteInkCommitted).toHaveBeenCalledTimes(1);
        expect(pageInk.clearRemoteInk).toHaveBeenCalledTimes(1);
        expect(scoreInk.applyRemoteInk).toHaveBeenCalledTimes(2);
    });

    it('gives a read-only viewer no live publisher for the page', () => {
        const { handle } = connect(false);
        const pageInk = fakeInk();

        handle.attachPage({ lessonPageId: 'page-1' } as AnnotationStore, pageInk);

        expect(pageInk.setLivePublisher).not.toHaveBeenCalled();
    });
});
