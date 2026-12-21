import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router';

import { mapAuthError } from '@/features/auth/authErrors';
import {
    type ResolveAuthNext,
    clearGoogleAuthNext,
    detachGoogleAuthNext,
    isFreshGoogleTeacher,
    markGoogleSignupCounted,
    takeGoogleAuthNext,
} from '@/features/auth/googleSignIn';
import { isRegisteredSession, useSession } from '@/features/auth/session';
import { track } from '@/lib/webEvents';
import { BrandShell } from '@/ui/BrandShell';
import { LoadingText } from '@/ui/Loading';
import { linkClassName } from '@/ui/classNames';

/** True when the URL still carries tokens / PKCE that Supabase must exchange. */
const hasPendingAuthParams = (): boolean => {
    const hash = new URLSearchParams(window.location.hash.replace(/^#/, ''));
    const query = new URLSearchParams(window.location.search);
    const type = hash.get('type') ?? query.get('type');
    return Boolean(
        hash.get('access_token') ||
        hash.get('refresh_token') ||
        query.get('code') ||
        type === 'signup' ||
        type === 'email' ||
        type === 'recovery',
    );
};

const readAuthErrorFromUrl = (): string | null => {
    const params = new URLSearchParams(window.location.search);
    const hashParams = new URLSearchParams(window.location.hash.replace(/^#/, ''));
    const code = params.get('error_code') ?? hashParams.get('error_code') ?? '';
    const description =
        params.get('error_description') ??
        hashParams.get('error_description') ??
        params.get('error') ??
        hashParams.get('error');
    if (!description && !code) {
        return null;
    }
    // error_code wins inside mapAuthError, so an expired email link
    // (access_denied + otp_expired) stays a link error, and a Google cancel
    // (access_denied with no other code) does not.
    const message = (description ?? code).replace(/\+/g, ' ');
    return mapAuthError(code ? { code, message } : message);
};

/**
 * OAuth / email-confirm landing. Password recovery redirects to `/update-password`.
 *
 * When the URL still carries tokens/PKCE, only SIGNED_IN (token exchange) finishes —
 * never INITIAL_SESSION, which may be a stale guest session that would wipe the link.
 */
export const AuthCallbackPage = () => {
    const navigate = useNavigate();
    const urlError = readAuthErrorFromUrl();
    const [pendingAuth] = useState(hasPendingAuthParams);
    const { session, loading, lastEvent } = useSession();
    const [timedOut, setTimedOut] = useState(false);
    const heldNextRef = useRef<ResolveAuthNext | null>(null);
    const navigatedRef = useRef(false);

    const signedIn = pendingAuth
        ? lastEvent === 'SIGNED_IN' && isRegisteredSession(session)
        : !loading && isRegisteredSession(session);

    useEffect(() => {
        if (urlError || signedIn) {
            return;
        }
        const timeout = window.setTimeout(() => setTimedOut(true), 8000);
        return () => window.clearTimeout(timeout);
    }, [urlError, signedIn]);

    useEffect(() => {
        if (urlError) {
            clearGoogleAuthNext();
            return;
        }
        if (navigatedRef.current) {
            return;
        }
        if (timedOut && !heldNextRef.current) {
            heldNextRef.current = detachGoogleAuthNext();
        }
        if (!signedIn || !session) {
            return;
        }
        navigatedRef.current = true;
        // A new Google teacher is the same account a password sign-up creates:
        // GoTrue inserted the user, the age-gate hook admitted provider
        // google, and the teacher-signup alert trigger already ran. Count the
        // sign-up once, then open the page a password sign-in opens.
        //
        // track() drops events on /auth and /assignments. This page is still
        // /auth/callback, and the stored next may be /assignments, so a bare
        // track('signup_completed') never reaches record_web_events. Password
        // sign-up records the same event from /register. /library is not
        // excluded and is where a new teacher lands.
        if (isFreshGoogleTeacher(session, Date.now()) && markGoogleSignupCounted(session.user.id)) {
            track('signup_completed', '/library');
        }
        const next = heldNextRef.current
            ? heldNextRef.current(session.user.email)
            : takeGoogleAuthNext(session.user.email);
        navigate(next, { replace: true });
    }, [urlError, timedOut, signedIn, session, navigate]);

    if (urlError) {
        return (
            <BrandShell title="Sign-in failed" subtitle={urlError}>
                <p className="text-center text-sm text-stone-600">
                    <Link to="/login" className={linkClassName}>
                        Back to log in
                    </Link>
                </p>
            </BrandShell>
        );
    }

    if (timedOut && !signedIn) {
        return (
            <BrandShell
                title="Sign-in didn't complete"
                subtitle="The link may have expired. Request a new one and try again."
            >
                <p className="text-center text-sm text-stone-600">
                    <Link to="/login" className={linkClassName}>
                        Back to log in
                    </Link>
                </p>
            </BrandShell>
        );
    }

    return (
        <BrandShell title="Signing you in…">
            <LoadingText className="text-center text-sm">Please wait a moment.</LoadingText>
        </BrandShell>
    );
};
