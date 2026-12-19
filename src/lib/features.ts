/**
 * Build-time switches for features that are built but not part of the current
 * release. Each defaults OFF: a deploy turns one on by setting its VITE_FEATURE_*
 * variable to "1". Gate every entry point on these (buttons, background
 * requests, lazy chunks) so a switched-off feature costs nothing at runtime.
 */
const flag = (value: string | undefined): boolean => value === '1';

export const features = {
    /** Play-along: score analysis (OMR), the transport bar and audio playback. */
    playalong: flag(import.meta.env.VITE_FEATURE_PLAYALONG),
    /** Fingering suggestions: the toolbar's Fingering tool and the viewer overlay. */
    fingering: flag(import.meta.env.VITE_FEATURE_FINGERING),
    /** Print handwriting: on-device conversion of handwritten digits and symbols to type. */
    printHandwriting: flag(import.meta.env.VITE_FEATURE_PRINT_HANDWRITING),
    /**
     * Smart import: reading the markings already on a scanned score — the
     * post-upload offer, the viewer's import button and its AI pass
     * (analyze-annotations → Anthropic). Off at launch.
     */
    smartImport: flag(import.meta.env.VITE_FEATURE_SMART_IMPORT),
    /** Share v2: Google-Docs-style sharing (general access link, specific people). Off until Max turns it on. */
    shareV2: flag(import.meta.env.VITE_FEATURE_SHARE_V2),
    /**
     * Lesson calls: one-to-one video lesson calls on a score. Off until Max
     * turns it on; the Edge Functions also need `LESSON_CALL_ENABLED=1`.
     */
    lessonCall: flag(import.meta.env.VITE_FEATURE_LESSON_CALL),
} as const;
