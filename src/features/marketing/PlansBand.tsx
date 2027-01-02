import type { CSSProperties, ReactNode } from 'react';

import { initialBillingCountry } from '@/features/billing/billingRegion';
import { priceFor, tierCards } from '@/features/billing/pricing';
import { useInViewOnce } from '@/features/marketing/useInViewOnce';
import { features } from '@/lib/features';
import type { BillingTier } from '@/types/database';

import {
    currencyForCountry,
    formatMoney,
    REFUND_WINDOW_DAYS,
    type Currency,
} from '../../../supabase/functions/_shared/billingTerms';

/**
 * The plans, as the pricing dialog and checkout see them: names and taglines
 * from tierCards, amounts and captions (each with its tax treatment) from
 * priceFor in the visitor's currency. Nothing here is typed in, so the page
 * cannot name a different price. The cards' feature lists stay in the dialog.
 */
const PRICING_LINES: Record<BillingTier, string> = {
    free: '3 cloud scores',
    personal: 'For one player',
    teacher: 'Adds your students',
    academy: 'Up to 5 teachers',
};

export const PlansBand = ({
    headingLevel = 2,
    variant = 'landing',
    action,
}: {
    headingLevel?: 1 | 2;
    variant?: 'landing' | 'pricing';
    action?: (tier: BillingTier, currency: Currency) => ReactNode;
}) => {
    const Heading = headingLevel === 1 ? 'h1' : 'h2';
    const CardHeading = headingLevel === 1 ? 'h2' : 'h3';
    const { ref, inView } = useInViewOnce<HTMLElement>(0.15);
    const currency = currencyForCountry(initialBillingCountry());
    const pricing = variant === 'pricing';
    const cards = tierCards(features).flatMap((card) => {
        const price = priceFor(card.tier, 'monthly', currency);
        if (!price) {
            return [];
        }
        return [
            {
                ...card,
                tagline: pricing ? PRICING_LINES[card.tier] : card.tagline,
                price:
                    pricing && card.tier === 'free'
                        ? { ...price, amount: formatMoney(0, currency), caption: 'per month' }
                        : price,
            },
        ];
    });
    return (
        <section
            ref={ref}
            id="plans"
            tabIndex={-1}
            aria-labelledby="plans-title"
            className={`scroll-mt-4 border-t border-ink/10 pt-12 pb-14 outline-none lg:pt-[72px] lg:pb-[88px]${
                inView ? ' is-revealed' : ''
            }`}
        >
            <Heading
                id="plans-title"
                className="ink-rise font-display text-[34px] leading-[1.05] font-semibold tracking-[-0.02em] lg:text-[clamp(34px,3.6vw,48px)]"
            >
                Free to start. <em>Students never pay.</em>
            </Heading>
            <ul className="mt-[26px] grid gap-3 sm:grid-cols-2 sm:gap-5 lg:mt-9 lg:grid-cols-4">
                {cards.map((card, i) => {
                    const featured = card.tier === 'teacher';
                    return (
                        <li
                            key={card.tier}
                            data-tier={card.tier}
                            className={`ink-rise rounded-[14px] px-5 py-[18px] sm:rounded-2xl sm:px-6 sm:pt-[26px] sm:pb-7 ${
                                featured
                                    ? 'ink-plan-featured bg-ink text-paper'
                                    : 'border border-ink/12 bg-white text-ink'
                            }`}
                            style={{ '--i': i + 1 } as CSSProperties}
                        >
                            <div className="flex flex-wrap items-baseline justify-between gap-x-3 sm:block">
                                <CardHeading className="text-[17px] font-semibold">{card.name}</CardHeading>
                                <p
                                    className={`text-[15px] tabular-nums sm:mt-3.5 sm:text-sm ${
                                        featured ? 'text-stone-300' : 'text-stone-600'
                                    }`}
                                >
                                    <span
                                        className={`font-display text-[28px] leading-none font-semibold sm:block sm:text-[44px] ${
                                            featured ? 'text-paper' : 'text-ink'
                                        }`}
                                    >
                                        {card.price.amount}
                                    </span>{' '}
                                    <span className="sm:mt-1.5 sm:block">{card.price.caption}</span>
                                </p>
                            </div>
                            <p
                                className={`mt-2 text-[15px] leading-[1.45] sm:mt-[18px] sm:leading-normal ${
                                    featured ? 'text-stone-200' : 'text-stone-700'
                                }`}
                            >
                                {card.tagline}
                            </p>
                            {action?.(card.tier, currency)}
                        </li>
                    );
                })}
            </ul>
            <p className="ink-rise mt-[18px] text-sm leading-normal text-stone-600 sm:mt-6 sm:text-[15px] sm:leading-[1.55]">
                Pay annually and get two months free. Changed your mind? You get a full refund if you ask within{' '}
                {REFUND_WINDOW_DAYS} days of your first charge.
            </p>
        </section>
    );
};
