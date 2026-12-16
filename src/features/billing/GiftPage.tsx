import { useEffect, useState } from 'react';
import { useLocation, useNavigate } from 'react-router';

import { type GiftDeadState, type GiftPreview, previewGift } from '@/features/billing/giftApi';
import { SignInArt } from '@/features/marketing/SignInArt';
import { tokenFromHash } from '@/features/share/shareLinkText';
import { SplitBrandShell } from '@/ui/BrandShell';
import { Button } from '@/ui/Button';
import { ErrorText } from '@/ui/ErrorText';
import { LoadingText } from '@/ui/Loading';

import { formatGrantLength } from '../../../supabase/functions/_shared/billingOutbox';

type View =
    | { kind: 'loading' }
    | { kind: 'failed' }
    | { kind: 'dead'; state: GiftDeadState }
    | Extract<GiftPreview, { kind: 'valid' }>;

const DEAD_COPY: Record<GiftDeadState, { title: string; line?: string }> = {
    used: {
        title: 'This invite has already been used',
        line: 'If you set up your account with it, sign in and your free access is there.',
    },
    expired: { title: 'This invite has expired.' },
    revoked: { title: 'This invite is no longer active.' },
    invalid: { title: 'This invite is no longer active.' },
};

const TIER_NAME = { teacher: 'Teacher', personal: 'Personal' } as const;

const viewOf = (preview: GiftPreview): View => {
    switch (preview.kind) {
        case 'valid':
        case 'dead':
            return preview;
        case 'failed':
        case 'rate_limited':
            return { kind: 'failed' };
    }
};

export const GiftPage = () => {
    const token = tokenFromHash(useLocation().hash);
    return <GiftView key={token ?? ''} token={token} />;
};

const GiftView = ({ token }: { token: string | null }) => {
    const [view, setView] = useState<View>(() => (token ? { kind: 'loading' } : { kind: 'dead', state: 'invalid' }));

    useEffect(() => {
        if (!token) {
            return;
        }
        let current = true;
        void previewGift(token).then((preview) => {
            if (current) {
                setView(viewOf(preview));
            }
        });
        return () => {
            current = false;
        };
    }, [token]);

    switch (view.kind) {
        case 'loading':
            return (
                <SplitBrandShell art={<SignInArt />} title="Invite">
                    <LoadingText className="text-center">Opening your invite…</LoadingText>
                </SplitBrandShell>
            );
        case 'failed':
            return (
                <SplitBrandShell art={<SignInArt />} title="Invite">
                    <ErrorText className="text-center">Could not open this invite. Try again in a moment.</ErrorText>
                </SplitBrandShell>
            );
        case 'dead':
            return <DeadGift state={view.state} />;
        case 'valid':
            return (
                <SplitBrandShell
                    art={<SignInArt />}
                    titleKind="sentence"
                    aboveTitle={<p className="mb-2 text-[13px] text-stone-600">From Max</p>}
                    title={`${formatGrantLength(view.days)} of ${TIER_NAME[view.tier]}, free`}
                    subtitle="Unlimited scores, a student roster, and live marking. No card needed."
                />
            );
    }
};

const DeadGift = ({ state }: { state: GiftDeadState }) => {
    const navigate = useNavigate();
    const { title, line } = DEAD_COPY[state];
    return (
        <SplitBrandShell art={<SignInArt />} titleKind="sentence" title={title} subtitle={line}>
            <Button size="lg" className="w-full" onClick={() => navigate('/login')}>
                Sign in
            </Button>
            <p className="mt-4 text-sm leading-normal text-stone-600">
                Not you? Ask Max for a new link by replying to his message.
            </p>
        </SplitBrandShell>
    );
};
