import { AlertDialog } from '@base-ui/react/alert-dialog';
import { Dialog as BaseDialog } from '@base-ui/react/dialog';
import { useEffect, useRef } from 'react';
import type { PointerEvent as ReactPointerEvent, MouseEvent as ReactMouseEvent, RefObject } from 'react';

import { prefersReducedMotion } from '@/lib/motion';
import { CloseButton } from '@/ui/CloseButton';
import type { DialogMaxWidth, DialogProps, DialogSize } from '@/ui/Dialog';
import { dialogTitleClassName } from '@/ui/dialogTitle';
import { dialogStack } from '@/ui/dialogStack';

/** A sheet dragged down this far (px), or flicked faster than this (px/ms), closes. */
const SHEET_CLOSE_DISTANCE = 96;
const SHEET_CLOSE_VELOCITY = 0.5;

/**
 * Drag a phone sheet down by its grab bar to dismiss it. The sheet follows the
 * finger 1:1 (transform only, no layout), and on release either closes or
 * springs back on the drawer curve (jumps back, under reduced motion). Only the bar starts a drag, so the sheet's
 * own content still scrolls normally. Pointer capture keeps the drag alive
 * when the finger leaves the bar.
 */
const useSheetDrag = (popupRef: RefObject<HTMLDivElement | null>, onClose: () => void) => {
    const drag = useRef<{ id: number; y: number; t: number; dy: number } | null>(null);
    const setOffset = (dy: number, animate: boolean) => {
        const popup = popupRef.current;
        if (popup) {
            // The spring back is movement for its own sake: under reduced
            // motion the sheet returns to rest at once.
            popup.style.transition =
                animate && !prefersReducedMotion() ? 'transform var(--duration-enter) var(--ease-drawer)' : 'none';
            popup.style.transform = dy > 0 ? `translateY(${dy}px)` : '';
        }
    };
    return {
        onPointerDown: (event: ReactPointerEvent<HTMLElement>) => {
            if (event.button !== 0) {
                return;
            }
            event.currentTarget.setPointerCapture?.(event.pointerId);
            drag.current = { id: event.pointerId, y: event.clientY, t: event.timeStamp, dy: 0 };
        },
        onPointerMove: (event: ReactPointerEvent<HTMLElement>) => {
            const current = drag.current;
            if (!current || current.id !== event.pointerId) {
                return;
            }
            current.dy = Math.max(0, event.clientY - current.y);
            setOffset(current.dy, false);
        },
        onPointerUp: (event: ReactPointerEvent<HTMLElement>) => {
            const current = drag.current;
            drag.current = null;
            if (!current || current.id !== event.pointerId) {
                return;
            }
            const velocity = current.dy / Math.max(1, event.timeStamp - current.t);
            if (current.dy > SHEET_CLOSE_DISTANCE || (current.dy > 24 && velocity > SHEET_CLOSE_VELOCITY)) {
                onClose();
            } else {
                setOffset(0, true);
            }
        },
        onPointerCancel: () => {
            drag.current = null;
            setOffset(0, true);
        },
    };
};

const MAX_WIDTH_CLASS: Record<DialogMaxWidth, string> = {
    440: 'max-w-[440px]',
    448: 'max-w-md',
    460: 'max-w-[460px]',
    480: 'max-w-[480px]',
    500: 'max-w-[500px]',
    520: 'max-w-[520px]',
    540: 'max-w-[540px]',
    560: 'max-w-[560px]',
};

/** A wide panel is 1120px; an md panel takes its width from `maxWidth`. */
const panelSizeClasses = (size: DialogSize, maxWidth: DialogMaxWidth) =>
    size === 'wide' ? 'max-w-[1120px] rounded-[24px]' : `${MAX_WIDTH_CLASS[maxWidth]} rounded-[22px]`;

export interface DialogPanelProps extends DialogProps {
    /** This dialog's entry on dialogStack, which the Dialog wrapper holds. */
    stackId: symbol;
}

/**
 * The app modal, on Base UI's Dialog: portalled to <body>, focus trapped and
 * returned to where it was, Escape to close, page scroll locked and the rest
 * of the page inert while it is open. Open while mounted. Its own chunk,
 * loaded by ui/Dialog (which callers use) on first open or before.
 *
 * The scrim closes it only when a press both starts and ends on the scrim, so
 * selecting text in a field and letting go outside the panel does not throw
 * the dialog away. The viewport (the scrim's hit area) carries data-ui-overlay
 * so the viewer's gesture layer ignores pointer events that land on it.
 */
export const DialogPanel = ({
    label,
    onClose,
    children,
    initialFocus,
    withHeader = true,
    sheet = false,
    alert = false,
    size = 'md',
    maxWidth = 448,
    stackId,
}: DialogPanelProps) => {
    const popupRef = useRef<HTMLDivElement | null>(null);
    const onCloseRef = useRef(onClose);
    const pressStartedOnScrim = useRef(false);

    useEffect(() => {
        onCloseRef.current = onClose;
    }, [onClose]);

    const onOpenChange = (open: boolean, details: BaseDialog.Root.ChangeEventDetails) => {
        if (open) {
            return;
        }
        // Escape belongs to the top dialog: a confirm opened over another
        // dialog closes alone, even when the two are not nested in React.
        if (details.reason === 'escape-key' && dialogStack[dialogStack.length - 1] !== stackId) {
            details.cancel();
            return;
        }
        onCloseRef.current();
    };

    const onScrimPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
        pressStartedOnScrim.current = event.target === event.currentTarget;
    };
    const onScrimClick = (event: ReactMouseEvent<HTMLDivElement>) => {
        const startedOnScrim = pressStartedOnScrim.current;
        pressStartedOnScrim.current = false;
        if (!alert && startedOnScrim && event.target === event.currentTarget) {
            onCloseRef.current();
        }
    };

    const flush = sheet === 'flush';
    const flushClasses = flush
        ? 'max-sm:max-h-[90dvh] max-sm:max-w-none max-sm:rounded-b-none max-sm:px-[max(1.125rem,var(--safe-left),var(--safe-right))] max-sm:pb-[max(2.125rem,var(--safe-bottom))]'
        : '';
    const Parts = alert ? AlertDialog : BaseDialog;
    const sheetDrag = useSheetDrag(popupRef, () => onCloseRef.current());

    return (
        // Pointer dismissal is ours (the scrim handlers); Base UI's would
        // close on a press that only ended outside the panel.
        <Parts.Root open onOpenChange={onOpenChange} disablePointerDismissal>
            <Parts.Portal>
                <Parts.Backdrop className="ui-scrim-fade fixed inset-0 z-40 bg-scrim" />
                <Parts.Viewport
                    data-ui-overlay
                    onPointerDown={onScrimPointerDown}
                    onClick={onScrimClick}
                    className={`fixed inset-0 z-40 flex justify-center ${size === 'full' ? '' : flush ? 'sm:p-4' : 'p-4'} ${sheet ? 'items-end sm:items-center' : 'items-center'}`}
                >
                    <Parts.Popup
                        ref={popupRef}
                        // Base UI marks the rest of the page inert; aria-modal says so
                        // to assistive tech that reads the attribute.
                        aria-modal="true"
                        aria-label={label}
                        initialFocus={initialFocus ?? popupRef}
                        className={
                            size === 'full'
                                ? 'size-full overflow-y-auto overscroll-contain bg-paper outline-none'
                                : `${sheet ? 'ui-sheet-pop' : 'ui-dialog-pop'} ${flushClasses} dialog-paper w-full ${panelSizeClasses(size, maxWidth)} overscroll-contain bg-paper p-7 shadow-[0_40px_90px_-30px_rgba(28,25,23,0.6),0_0_0_1px_rgba(28,25,23,0.08)] outline-none ${
                                      sheet
                                          ? 'max-h-[80dvh] overflow-y-auto overflow-x-hidden pb-[max(1.75rem,var(--safe-bottom))] pl-[max(1.75rem,var(--safe-left))] pr-[max(1.75rem,var(--safe-right))]'
                                          : 'max-h-[calc(100dvh-2rem)] overflow-y-auto'
                                  }`
                        }
                    >
                        {sheet ? (
                            // Phones only: the grab bar that drags the sheet away.
                            <div
                                {...sheetDrag}
                                aria-hidden="true"
                                data-sheet-grabber
                                className="relative z-20 -mx-7 -mt-3 flex h-4 cursor-grab touch-none items-start justify-center sm:hidden"
                            >
                                <span className="h-1 w-10 rounded-full bg-stone-300" />
                            </div>
                        ) : null}
                        {withHeader ? (
                            // Sticky, bleeding over the panel padding, so Close stays in reach while a
                            // long dialog scrolls and the content passes under an opaque header. The gap
                            // below stays a margin: some dialogs tuck a subtitle into it with -mt-2.
                            // -top-7: the sticky edge is the panel's content box, not its border.
                            <div
                                className={`sticky -top-7 z-10 -mt-7 mb-3 flex items-start justify-between gap-4 bg-paper pt-7 ${
                                    sheet
                                        ? '-ml-[max(1.75rem,var(--safe-left))] -mr-[max(1.75rem,var(--safe-right))] pl-[max(1.75rem,var(--safe-left))] pr-[max(1.75rem,var(--safe-right))]'
                                        : '-mx-7 px-7'
                                }`}
                            >
                                <Parts.Title
                                    className={`${dialogTitleClassName} ${flush ? 'max-sm:text-2xl' : ''} min-w-0 [overflow-wrap:anywhere]`}
                                >
                                    {label}
                                </Parts.Title>
                                <CloseButton
                                    onClick={() => onCloseRef.current()}
                                    className="-mt-2.5 -mr-2.5 size-11 rounded-xl text-ink-muted hover:bg-ink/5"
                                />
                            </div>
                        ) : null}
                        {children}
                    </Parts.Popup>
                </Parts.Viewport>
            </Parts.Portal>
        </Parts.Root>
    );
};
