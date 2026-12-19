import { PLAN_LABELS } from '@/features/billing/pricing';
import type { EffectiveTier } from '@/types/database';
import { Badge } from '@/ui/Badge';

export interface PlanBadgeProps {
    tier: EffectiveTier;
    status?: string | null;
    className?: string;
}

/**
 * Plan pill for the account cluster. Free is quiet; paid tiers are accented.
 *
 * 'student' is labelled defensively rather than left to render `undefined`: a
 * provisioned student never sees this chrome, and if one ever did, the honest
 * answer is what they are, not a plan they cannot buy.
 */
export const PlanBadge = ({ tier, status, className = '' }: PlanBadgeProps) => {
    const isPaid = tier !== 'free' && tier !== 'student';
    const trialing = isPaid && status === 'trialing';
    const classes = [trialing ? 'bg-rose-100! text-rose-800!' : '', className].filter(Boolean).join(' ');
    return (
        <Badge tone={isPaid ? 'accent' : 'neutral'} className={classes}>
            {trialing ? `${PLAN_LABELS[tier]} · trial` : PLAN_LABELS[tier]}
        </Badge>
    );
};
