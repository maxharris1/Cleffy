import type { ReactNode } from 'react';
import { Link } from 'react-router';

import { useMediaQuery } from '@/lib/useMediaQuery';
import { LoadingText } from '@/ui/Loading';
import { Wordmark } from '@/ui/Wordmark';

interface BrandShellProps {
    title: string;
    subtitle?: string;
    children?: ReactNode;
}

interface SplitBrandShellProps extends Omit<BrandShellProps, 'title'> {
    title?: string;
    art: ReactNode;
    aboveTitle?: ReactNode;
    footer?: ReactNode;
    titleKind?: TitleKind;
}

/** heading: a short name ("Log in"). sentence: a full-sentence title, set smaller. */
type TitleKind = 'heading' | 'sentence';

/* The column wraps with overflow-wrap:anywhere, which splits inside ordinary
   words of a long sentence; break-word only splits a word wider than the column. */
const SPLIT_TITLE_CLASSES: Record<TitleKind, string> = {
    heading: 'text-[44px] leading-[1.02] tracking-[-0.02em] text-balance sm:text-[60px]',
    sentence: 'text-[28px] leading-[1.12] tracking-[-0.01em] text-pretty [overflow-wrap:break-word] sm:text-[36px]',
};

const BRAND_CLASS = 'landing-brand font-display text-3xl font-semibold leading-none';

const BrandFrame = ({ brand, title, subtitle, children }: BrandShellProps & { brand: ReactNode }) => (
    <main className="paper-page safe-brand-shell flex min-h-full flex-col items-center justify-center">
        <div className="brand-enter w-full max-w-sm text-center">
            {brand}
            <div className="brand-rule mx-auto" aria-hidden="true" />
            <h1 className="mt-6 font-display text-2xl font-semibold tracking-tight text-stone-800">{title}</h1>
            {subtitle ? (
                <p className="mt-2 text-sm leading-relaxed text-stone-600 [overflow-wrap:anywhere]">{subtitle}</p>
            ) : null}
            {children ? <div className="mt-8 text-left">{children}</div> : null}
        </div>
    </main>
);

/** Tailwind's `lg`, which the pane's `lg:flex` below also uses. */
const SPLIT_WIDE = '(min-width: 64rem)';

/**
 * The art pane, mounted only where there is room to show it. CSS alone would
 * hide it on a phone but still download its image and handwriting font.
 */
const SplitArt = ({ children }: { children: ReactNode }) => {
    const wide = useMediaQuery(SPLIT_WIDE);
    return wide ? (
        <aside
            aria-hidden="true"
            inert
            className="hidden min-w-0 flex-[1.15_1_460px] flex-col items-center justify-center bg-ink px-14 py-16 text-paper select-none lg:flex"
        >
            {children}
        </aside>
    ) : null;
};

export const SplitBrandShell = ({
    title,
    subtitle,
    children,
    art,
    aboveTitle,
    footer,
    titleKind = 'heading',
}: SplitBrandShellProps) => (
    <div className="paper-page flex min-h-full">
        <main className="safe-split-pane flex min-w-0 flex-1 flex-col lg:flex-[1_1_420px]">
            <div>
                <Link
                    to="/"
                    className="inline-flex text-[30px] leading-none pointer-coarse:-my-[7px] pointer-coarse:py-[7px]"
                >
                    <Wordmark />
                </Link>
            </div>
            <div className="brand-enter mx-auto my-auto w-full max-w-[400px] min-w-0 py-10 [overflow-wrap:anywhere] lg:mx-0">
                {aboveTitle}
                {title ? (
                    <h1
                        className={`display-opsz font-display font-semibold text-ink ${SPLIT_TITLE_CLASSES[titleKind]}`}
                    >
                        {title}
                    </h1>
                ) : null}
                {subtitle ? (
                    <p className="mt-3.5 text-[17px] leading-normal text-pretty text-stone-600">{subtitle}</p>
                ) : null}
                {children ? <div className="mt-[30px]">{children}</div> : null}
            </div>
            {footer}
        </main>
        <SplitArt>{art}</SplitArt>
    </div>
);

/** Cleffy brand frame used by auth, join, and empty/error surfaces. */
export const BrandShell = (props: BrandShellProps) => (
    <BrandFrame
        {...props}
        brand={
            <Link to="/" className={BRAND_CLASS}>
                Cleffy
            </Link>
        }
    />
);

/**
 * The same frame with no router in it, for the crash screen. The error
 * boundary sits above BrowserRouter so it catches the router's own failures,
 * and a `<Link>` there throws "useContext(...) is null" while the screen is
 * drawn — a crash screen that crashes is a blank page. A plain anchor is also
 * the right way out of a broken page: a full load.
 */
export const StaticBrandShell = (props: BrandShellProps) => (
    <BrandFrame
        {...props}
        brand={
            <a href="/" className={BRAND_CLASS}>
                Cleffy
            </a>
        }
    />
);

export const BrandLoading = () => (
    <main className="paper-page flex min-h-full items-center justify-center pt-[var(--safe-top)]">
        <LoadingText>Loading…</LoadingText>
    </main>
);
