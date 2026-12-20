import { useEffect, useState } from 'react';

import type { AuthNextPath } from '@/features/auth/authRedirect';
import { GoogleSignInError, clearGoogleAuthNext, startGoogleSignIn } from '@/features/auth/googleSignIn';
import { GOOGLE_SIGN_IN_UNAVAILABLE } from '@/features/auth/authErrors';
import { Button } from '@/ui/Button';
import { ErrorText } from '@/ui/ErrorText';
import { SwapLabel } from '@/ui/SwapLabel';

/** The Google "G", decorative. The button's name is the text beside it. */
const GoogleMark = () => (
    <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true" focusable="false">
        <path
            fill="#4285F4"
            d="M17.64 9.2c0-.637-.057-1.251-.164-1.84H9v3.481h4.844a4.14 4.14 0 0 1-1.796 2.716v2.259h2.908c1.702-1.567 2.684-3.875 2.684-6.615z"
        />
        <path
            fill="#34A853"
            d="M9 18c2.43 0 4.467-.806 5.956-2.18l-2.908-2.259c-.806.54-1.837.86-3.048.86-2.344 0-4.328-1.584-5.036-3.711H.957v2.332A8.997 8.997 0 0 0 9 18z"
        />
        <path
            fill="#FBBC05"
            d="M3.964 10.71A5.41 5.41 0 0 1 3.682 9c0-.593.102-1.17.282-1.71V4.958H.957A8.996 8.996 0 0 0 0 9c0 1.452.348 2.827.957 4.042l3.007-2.332z"
        />
        <path
            fill="#EA4335"
            d="M9 3.58c1.321 0 2.508.454 3.44 1.345l2.582-2.58C13.463.891 11.426 0 9 0A8.997 8.997 0 0 0 .957 4.958L3.964 7.29C4.672 5.163 6.656 3.58 9 3.58z"
        />
    </svg>
);

/**
 * Continue with Google, under the email form on the teacher sign-in and
 * sign-up pages. A provider that is not switched on stays on this page.
 */
export const GoogleSignInButton = ({
    next,
    divider = 'above',
    onStart,
}: {
    next: AuthNextPath;
    divider?: 'above' | 'below';
    onStart?: () => void;
}) => {
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);

    // A leftover next from a round trip the person abandoned (back from
    // Google, then this page again) must not steer a later email link.
    useEffect(() => {
        clearGoogleAuthNext();
    }, []);

    const onClick = async () => {
        setError(null);
        setBusy(true);
        onStart?.();
        try {
            await startGoogleSignIn(next);
        } catch (err) {
            setError(err instanceof GoogleSignInError ? err.message : GOOGLE_SIGN_IN_UNAVAILABLE);
            setBusy(false);
        }
    };

    const separator = (
        <div className={`flex items-center gap-3${divider === 'below' ? ' mt-4' : ''}`} aria-hidden="true">
            <span className="h-px flex-1 bg-[#e3dfd3]" />
            <span className="text-[13px] text-ink-muted">or</span>
            <span className="h-px flex-1 bg-[#e3dfd3]" />
        </div>
    );

    return (
        <div className={divider === 'below' ? 'mb-4' : 'mt-4'}>
            {divider === 'above' ? separator : null}
            <Button
                variant="secondary"
                size="lg"
                className={`${divider === 'above' ? 'mt-4 ' : ''}w-full`}
                disabled={busy}
                onClick={() => void onClick()}
            >
                <GoogleMark />
                <SwapLabel
                    labels={{ idle: 'Continue with Google', busy: 'Continuing…' }}
                    active={busy ? 'busy' : 'idle'}
                />
            </Button>
            {error ? <ErrorText className="mt-2.5">{error}</ErrorText> : null}
            {divider === 'below' ? separator : null}
        </div>
    );
};
