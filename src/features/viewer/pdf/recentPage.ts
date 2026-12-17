import { onAccountChange } from '@/lib/accountMemory';
import { originalPath } from '@/lib/sharedOriginalPath';
import { scoreTrial } from '@/lib/scoreTrial';
import type { DocumentRow } from '@/types/database';

// Only the base PDF layer of one immutable original. Never hold an element
// from the DOM (it retains the React tree), or any committed/live ink layers.
const MAX_PIXELS = 4_000_000;
const TTL = 45_000;
let recent:
    { key: string; scale: number; canvas: HTMLCanvasElement; expiry: ReturnType<typeof setTimeout> } | undefined;
let generation = 0;

export const recentPageKey = (account: string, doc: Pick<DocumentRow, 'id' | 'storage_path' | 'content_rev'>) =>
    scoreTrial === 'page' && account && originalPath.test(doc.storage_path)
        ? JSON.stringify([generation, account, doc.id, doc.storage_path, doc.content_rev ?? 0])
        : undefined;

const clear = () => {
    if (recent) {
        clearTimeout(recent.expiry);
        recent.canvas.width = recent.canvas.height = 0;
        recent = undefined;
    }
};
onAccountChange(() => {
    generation++;
    clear();
});

export const rememberPage = (key: string, scale: number, source: HTMLCanvasElement) => {
    if (
        !key.startsWith('[' + generation + ',') ||
        !source.width ||
        !source.height ||
        source.width * source.height > MAX_PIXELS
    )
        return;
    clear();
    const canvas = document.createElement('canvas');
    try {
        canvas.width = source.width;
        canvas.height = source.height;
        const ctx = canvas.getContext('2d');
        if (!ctx || ctx.isContextLost?.()) {
            canvas.width = canvas.height = 0;
            return;
        }
        ctx.drawImage(source, 0, 0);
        recent = { key, scale, canvas, expiry: setTimeout(clear, TTL) };
    } catch {
        // No spare backing store. Render normally next time.
        canvas.width = canvas.height = 0;
    }
};

export const restorePage = (key: string, scale: number, dest: HTMLCanvasElement, ctx: CanvasRenderingContext2D) => {
    if (!recent || recent.key !== key || recent.scale !== scale) return false;
    try {
        const source = recent.canvas;
        if (!source.width || !source.height || source.getContext('2d')?.isContextLost?.() || ctx.isContextLost?.())
            return false;
        dest.width = source.width;
        dest.height = source.height;
        ctx.drawImage(source, 0, 0);
        return true;
    } catch {
        clear();
        return false;
    }
};
