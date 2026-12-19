import type { ReactNode } from 'react';
import { Link, useLocation } from 'react-router';

import { preloadDemo } from '@/features/demo/demoPreload';
import { savePendingPlan } from '@/features/marketing/pendingPlan';
import { parseUtm } from '@/lib/attribution';
import { track } from '@/lib/webEvents';

/**
 * The query to carry on to /try and /register: exactly the utm_ tags
 * lib/attribution records for this page (parseUtm), and nothing else from the
 * query string. '' when there are none.
 */
const utmQuery = (search: string): string => {
    const query = new URLSearchParams(parseUtm(search) as Record<string, string>).toString();
    return query ? `?${query}` : '';
};

const warmDemo = () => {
    void preloadDemo();
};

/**
 * A link into the /try demo, carrying the page's utm_ tags. Reaching for it
 * (a pointer entering, keyboard focus, a touch) starts fetching the demo's
 * route, viewer and score, so it opens without a loading screen; nothing is
 * fetched before that.
 */
export const TryLink = ({
    className,
    children,
    'aria-label': ariaLabel,
}: {
    className: string;
    children: ReactNode;
    'aria-label'?: string;
}) => {
    const { search } = useLocation();
    return (
        <Link
            to={`/try${utmQuery(search)}`}
            aria-label={ariaLabel}
            className={className}
            onPointerEnter={warmDemo}
            onFocus={warmDemo}
            onTouchStart={warmDemo}
        >
            {children}
        </Link>
    );
};

/**
 * A Start free link: on to sign-up with this page's utm_ tags, counted as a
 * first-party signup_click (lib/webEvents). It clears any pending paid plan
 * before the caller's onClick, so only a plan card's own choice survives.
 */
export const StartFreeLink = ({
    className,
    children = 'Start free',
    onClick,
}: {
    className: string;
    children?: ReactNode;
    onClick?: () => void;
}) => {
    const { search } = useLocation();
    return (
        <Link
            to={`/register${utmQuery(search)}`}
            onClick={() => {
                savePendingPlan('free');
                onClick?.();
                track('signup_click');
            }}
            className={className}
        >
            {children}
        </Link>
    );
};

const NAV_START_BUTTON =
    'ink-button ink-button-line ink-button-nav inline-flex min-h-11 items-center whitespace-nowrap rounded-[10px] px-4 text-[15px] font-semibold text-paper sm:px-[18px]';

export const SignedOutLinks = () => (
    <>
        <Link
            to="/login"
            className="inline-flex min-h-11 items-center whitespace-nowrap text-[15px] font-medium text-paper hover:underline"
        >
            Log in
        </Link>
        <StartFreeLink className={NAV_START_BUTTON} />
    </>
);
