import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { ReactElement, ReactNode } from 'react';
import { createPortal } from 'react-dom';

import { isChunkLoadError, reloadForStaleChunk } from '@/lib/staleChunk';
import { menuBaseModule as menuBase } from '@/ui/lazyPrimitives';
import type { MenuOpenKey } from '@/ui/MenuBase';

/**
 * The app's dropdown menu, on Base UI's Menu: arrow keys and Home/End move
 * through the items, typing jumps to one, Escape closes and puts focus back on
 * the trigger, and the popup flips and shifts to stay on screen (collision
 * padding = the page gutter). It grows out of its trigger: Base UI publishes
 * --transform-origin, which .ui-menu-pop scales from.
 *
 * Non-modal: the page stays live behind an open menu, and a press outside
 * closes it and still lands where it was aimed.
 */
export interface MenuProps {
    /** The trigger's accessible name. */
    label: string;
    triggerClassName: string;
    triggerContent: ReactNode;
    triggerTitle?: string;
    /** Repeated list actions can keep their button until first use, even
     * when the popup code has already loaded. */
    deferUntilOpen?: boolean;
    disabled?: boolean;
    /** Accessible name of the menu itself, when it differs from the trigger's. */
    menuLabel?: string;
    /** Width and any extras for the popup. */
    popupClassName?: string;
    /** Which side of the trigger the popup opens on (it flips if it would not fit). Below by default. */
    side?: 'top' | 'bottom';
    /** Which edge of the trigger the popup lines up with. The end edge by default. */
    align?: 'start' | 'end';
    /** Controlled open state (the account menu closes on navigation). */
    open?: boolean;
    onOpenChange?: (open: boolean) => void;
    children: ReactNode;
}

/**
 * How long a released press holds back the switch to the loaded menu while
 * its click is still to come: a touch's click follows its pointerup (and its
 * pointerleave), and replacing the button in between would lose it.
 */
const PRESS_SETTLE_MS = 500;

/** The load-failure notice's width, its gap from the trigger, and the page gutter it keeps from the screen edges (px). */
const NOTICE_WIDTH = 240;
const NOTICE_OFFSET = 4;
const GUTTER = 16;

/**
 * Shown under a stand-in trigger when the menu's chunk could not be fetched
 * for an open and reloading the page is not the answer (offline, or a reload
 * for a stale chunk was already tried moments ago). Pressing the trigger
 * again tries the chunk again; any press elsewhere, a scroll or Escape puts
 * the notice away.
 */
const MenuLoadFailed = ({ anchor, onDismiss }: { anchor: DOMRect; onDismiss: () => void }) => {
    useEffect(() => {
        const onKeyDown = (event: KeyboardEvent) => {
            if (event.key === 'Escape') {
                onDismiss();
            }
        };
        document.addEventListener('pointerdown', onDismiss, true);
        document.addEventListener('scroll', onDismiss, { capture: true, passive: true });
        document.addEventListener('keydown', onKeyDown);
        return () => {
            document.removeEventListener('pointerdown', onDismiss, true);
            document.removeEventListener('scroll', onDismiss, true);
            document.removeEventListener('keydown', onKeyDown);
        };
    }, [onDismiss]);
    // Where the menu would have opened: under the trigger, its end edge on the
    // trigger's, kept off the screen edges by the page gutter (as the menu is).
    const width = Math.min(NOTICE_WIDTH, window.innerWidth - 2 * GUTTER);
    const left = Math.max(GUTTER, Math.min(anchor.right - width, window.innerWidth - GUTTER - width));
    const notice = useRef<HTMLParagraphElement | null>(null);
    const [top, setTop] = useState(anchor.bottom + NOTICE_OFFSET);
    useLayoutEffect(() => {
        // Measured before it paints: one that would run off the bottom of the
        // screen (a trigger low on the page) flips above the trigger, as the
        // menu does, and one that fits neither way is kept inside the gutter.
        const height = notice.current?.getBoundingClientRect().height ?? 0;
        const below = anchor.bottom + NOTICE_OFFSET;
        const above = anchor.top - NOTICE_OFFSET - height;
        const bottomEdge = window.innerHeight - GUTTER;
        if (below + height > bottomEdge && above >= GUTTER) {
            setTop(above);
        } else {
            setTop(Math.max(GUTTER, Math.min(below, bottomEdge - height)));
        }
    }, [anchor]);
    return createPortal(
        <p
            ref={notice}
            role="alert"
            style={{ top, left, width }}
            className="fixed z-50 rounded-xl border border-stone-200 bg-white px-3 py-2 text-sm text-stone-700 shadow-lg"
        >
            {navigator.onLine === false
                ? 'You’re offline, so this menu couldn’t open. Reconnect, then try again.'
                : 'This menu couldn’t open. Check your connection, then try again.'}
        </p>,
        document.body,
    );
};

/**
 * The Base UI menu (ui/MenuBase) is a lazy chunk. Until it has loaded, this
 * renders a stand-in trigger with the same look and accessible name; hovering
 * or focusing it warms the chunk, and pressing it opens the menu as soon as
 * the chunk is in. Once loaded (on idle, usually, well before anyone reaches
 * for a menu), every menu switches to the real one, carrying focus over if
 * the stand-in had it — but never under a pointer that is over it or pressing
 * it: a button swapped out from under the cursor loses its hover style until
 * the mouse moves, and one swapped out mid-press loses the click. A stand-in
 * that is pressed hands over as the menu opens.
 *
 * The keys that open Base UI's menu open the stand-in's too, landing where
 * Base UI's would: ArrowDown, Enter and Space on the first item, ArrowUp on
 * the last.
 *
 * An open that cannot fetch the chunk is not dropped as a prefetch's failure
 * is (even when it joined a prefetch already under way): a chunk from an
 * older build reloads the page (lib/staleChunk.ts), and when that is not
 * possible the trigger says the menu could not open, and a press tries again.
 */
export const Menu = (props: MenuProps) => {
    const loaded = useSyncExternalStore(menuBase.subscribe, menuBase.get, menuBase.get);
    const [hovered, setHovered] = useState(false);
    const [pressing, setPressing] = useState(false);
    const [openOnLoad, setOpenOnLoad] = useState(false);
    const [openKey, setOpenKey] = useState<MenuOpenKey | null>(null);
    const [focused, setFocused] = useState(false);
    /** Where the stand-in was when an open failed to load the menu; null when it has not. */
    const [failedAt, setFailedAt] = useState<DOMRect | null>(null);
    const standIn = useRef<HTMLButtonElement | null>(null);
    const settle = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
    useEffect(() => () => clearTimeout(settle.current), []);
    const dismissFailure = useCallback(() => setFailedAt(null), []);
    // Opened from outside (a controlled `open`, as a notice's button opens the
    // Export menu) before the chunk is in: fetch it, and the real menu mounts
    // open. One that cannot load hands the open back.
    const openedFromOutside = props.open === true && !loaded;
    const onOpenChangeRef = useRef(props.onOpenChange);
    useEffect(() => {
        onOpenChangeRef.current = props.onOpenChange;
    });
    useEffect(() => {
        if (openedFromOutside) {
            menuBase.load().catch(() => onOpenChangeRef.current?.(false));
        }
    }, [openedFromOutside]);

    if (
        loaded &&
        (openOnLoad || openKey !== null || (!hovered && !pressing && (!props.deferUntilOpen || props.open === true)))
    ) {
        // Opening hands focus to the popup itself (and back to the trigger on close).
        // A key's open is replayed on the real trigger, which has focus by then; one
        // whose stand-in lost focus while the chunk loaded is dropped.
        return (
            <loaded.MenuBase
                {...props}
                defaultOpen={openOnLoad}
                openWithKey={focused && openKey !== null ? openKey : undefined}
                focusTrigger={focused && !openOnLoad}
            />
        );
    }

    const { label, triggerClassName, triggerContent, triggerTitle, disabled = false, open, onOpenChange } = props;
    /** Load the menu for an open the user asked for; `undo` takes the open back if it cannot. */
    const loadForOpen = (undo: () => void) => {
        clearTimeout(settle.current);
        setFailedAt(null);
        menuBase.load().catch((error: unknown) => {
            if (isChunkLoadError(error) && reloadForStaleChunk()) {
                return;
            }
            undo();
            setFailedAt(standIn.current?.getBoundingClientRect() ?? null);
        });
    };
    const openWhenLoaded = () => {
        setOpenOnLoad(true);
        onOpenChange?.(true);
        loadForOpen(() => {
            setOpenOnLoad(false);
            onOpenChange?.(false);
        });
    };
    const openOnKey = (key: MenuOpenKey) => {
        setOpenKey(key);
        loadForOpen(() => setOpenKey(null));
    };
    return (
        <>
            <button
                ref={standIn}
                type="button"
                aria-label={label}
                aria-haspopup="menu"
                aria-expanded={open === true}
                title={triggerTitle}
                disabled={disabled}
                className={triggerClassName}
                onPointerEnter={() => {
                    setHovered(true);
                    menuBase.prefetch();
                }}
                onPointerLeave={() => setHovered(false)}
                onFocus={() => {
                    setFocused(true);
                    menuBase.prefetch();
                }}
                onBlur={() => setFocused(false)}
                onKeyDown={(event) => {
                    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                        // As Base UI's trigger does: the arrow opens the menu, not scrolls the page.
                        event.preventDefault();
                        openOnKey(event.key);
                    } else if (event.key === 'Enter' || event.key === ' ') {
                        // Enter and Space land on the first item, as ArrowDown does. The open
                        // is taken on the key, not on the click the button would fire for it:
                        // Space's click comes on keyup, and the chunk may be in by then, with
                        // this button swapped out from under the key. Cancel that click.
                        event.preventDefault();
                        if (!event.repeat) {
                            openOnKey('ArrowDown');
                        }
                    }
                }}
                onPointerDown={(event) => {
                    if (event.button === 0) {
                        clearTimeout(settle.current);
                        setPressing(true);
                        menuBase.prefetch();
                    }
                }}
                onPointerUp={() => {
                    clearTimeout(settle.current);
                    settle.current = setTimeout(() => setPressing(false), PRESS_SETTLE_MS);
                }}
                onPointerCancel={() => {
                    clearTimeout(settle.current);
                    setPressing(false);
                }}
                onClick={openWhenLoaded}
            >
                {triggerContent}
            </button>
            {failedAt ? <MenuLoadFailed anchor={failedAt} onDismiss={dismissFailure} /> : null}
        </>
    );
};

export interface MenuItemProps {
    children: ReactNode;
    onClick?: () => void;
    danger?: boolean;
    disabled?: boolean;
    /** Render as something else — a router <Link>, an <a>. */
    render?: ReactElement;
    className?: string;
}

/**
 * A menu item. A native <button> unless `render` swaps in a link. Items render
 * inside the popup, which exists only once the menu chunk has loaded.
 */
export const MenuItem = (props: MenuItemProps) => {
    const loaded = useSyncExternalStore(menuBase.subscribe, menuBase.get, menuBase.get);
    return loaded ? <loaded.MenuBaseItem {...props} /> : null;
};

export const MenuSeparator = () => {
    const loaded = useSyncExternalStore(menuBase.subscribe, menuBase.get, menuBase.get);
    return loaded ? <loaded.MenuBaseSeparator /> : null;
};

export interface MenuRadioGroupProps {
    /** Names the group of choices. */
    label: string;
    value: string;
    onValueChange: (value: string) => void;
    children: ReactNode;
}

/** A labelled group of menuitemradio choices, one of them checked. */
export const MenuRadioGroup = (props: MenuRadioGroupProps) => {
    const loaded = useSyncExternalStore(menuBase.subscribe, menuBase.get, menuBase.get);
    return loaded ? <loaded.MenuBaseRadioGroup {...props} /> : null;
};

export interface MenuRadioItemProps {
    value: string;
    children: ReactNode;
}

/** One choice in a MenuRadioGroup. */
export const MenuRadioItem = (props: MenuRadioItemProps) => {
    const loaded = useSyncExternalStore(menuBase.subscribe, menuBase.get, menuBase.get);
    return loaded ? <loaded.MenuBaseRadioItem {...props} /> : null;
};

export interface MenuCheckboxItemProps {
    checked: boolean;
    onCheckedChange: (checked: boolean) => void;
    title?: string;
    children: ReactNode;
}

/** An on/off option in a menu (menuitemcheckbox). */
export const MenuCheckboxItem = (props: MenuCheckboxItemProps) => {
    const loaded = useSyncExternalStore(menuBase.subscribe, menuBase.get, menuBase.get);
    return loaded ? <loaded.MenuBaseCheckboxItem {...props} /> : null;
};
