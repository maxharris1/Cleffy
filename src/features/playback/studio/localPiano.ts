import type { StudioGuideRenderer } from '@/features/playback/studio/Studio';

let localPiano: StudioGuideRenderer | null = null;

export const getLocalPiano = (): StudioGuideRenderer | null => (import.meta.env.DEV ? localPiano : null);

export const setLocalPiano = (guide: StudioGuideRenderer | null): void => {
    localPiano = guide;
};
