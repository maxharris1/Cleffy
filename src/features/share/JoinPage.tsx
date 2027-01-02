import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';

import { loadViewerPage } from '@/app/routePreload';
import { forgetLocalSession, requestAccountDeletion } from '@/features/account/accountDeletion';
import { attest16Gate } from '@/features/auth/ageCheck';
import { isRegisteredSession, signInAnonymouslyWithName, useSession } from '@/features/auth/session';
import { TurnstileField } from '@/features/auth/TurnstileField';
import { useTurnstileToken } from '@/features/auth/useTurnstileToken';
import { AgreementNote } from '@/features/legal/AgreementNote';
import { SignInArt } from '@/features/marketing/SignInArt';
import { peekShareLink, redeemShareLink } from '@/features/share/shareService';
import { prefetchNow } from '@/lib/idlePrefetch';
import { SplitBrandShell } from '@/ui/BrandShell';
import { Button } from '@/ui/Button';
import { ErrorText } from '@/ui/ErrorText';
import { LoadingText } from '@/ui/Loading';
import { TextField } from '@/ui/TextField';
import { linkClassName } from '@/ui/classNames';

const DEAD_LINK = 'This link is invalid, expired, or was revoked. Ask for a new one.';

/** The link's state as far as this page knows, before anyone has joined. */
type LinkCheck = 'checking' | 'live' | 'dead' | 'unknown';

/**
 * Share-link landing. If a session already exists (teacher clicking their own
 * link, returning student) we redeem with it — NEVER clobber it with a fresh
 * anonymous identity (plan §auth). Otherwise: check the link → quick name
 * prompt → anonymous sign-in → redeem → viewer.
 *
 * The check comes first because signing in is what creates a guest account:
 * asking a name and signing in before finding out the link was dead left an
 * anonymous auth user behind for every failed join. peek_share_link answers
 * without a session, so a dead link is reported before anyone is created, and
 * again just before sign-in (the link may have been revoked while the guest
 * was typing). A link that dies in the last moment between that check and the
 * redeem is still refused by redeem_share_link; the guest this page created
 * for it is then deleted again rather than left behind.
 */
export const JoinPage = () => {
    const { token } = useParams<{ token: string }>();
    const { session, loading } = useSession();
    const navigate = useNavigate();
    const [name, setName] = useState('');
    const [submitting, setSubmitting] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [linkCheck, setLinkCheck] = useState<LinkCheck>('checking');
    /**
     * The Turnstile token for the anonymous sign-in below, or null on a build
     * with no site key — which is every build today, and why this page is
     * unchanged until Max sets one.
     *
     * The widget is here because an anonymous sign-in is a POST to the SAME
     * captcha-protected GoTrue signup endpoint as a real sign-up: switching
     * `[auth.captcha]` on without this would make every share link refuse at
     * the name prompt. It is also the right place on its own merits — this is
     * the only page in the app that creates an auth user for a visitor with no
     * account, which makes it the cheapest user-creation endpoint we have.
     */
    const captcha = useTurnstileToken();
    /**
     * Waiting for the background token. Kept apart from `submitting`, which
     * swaps the form for a spinner and would unmount the widget mid-check.
     */
    const [verifying, setVerifying] = useState(false);
    /** Shown under the button, not as `error`, which would hide the challenge it points at. */
    const [captchaProblem, setCaptchaProblem] = useState<string | null>(null);
    /** True once a deleted guest's session is still in memory: leave by a full page load. */
    const [guestDiscarded, setGuestDiscarded] = useState(false);
    const redeemedRef = useRef(false);
    /** Set when THIS page signed a guest in, so a failed redeem may delete what it made. */
    const createdGuestRef = useRef(false);

    // Only a visitor without a session gets checked: one with a session is
    // redeemed straight away and creates nobody, so there is nothing to save.
    const needsCheck = !loading && !session && Boolean(token);
    useEffect(() => {
        if (!needsCheck || !token) {
            return;
        }
        let current = true;
        void peekShareLink(token).then((peek) => {
            if (current) {
                setLinkCheck(peek === null ? 'unknown' : peek.valid ? 'live' : 'dead');
                // The guest still has a name to type: fetch the viewer's code
                // meanwhile. Code only: it asks for no score and signs nobody in.
                if (peek?.valid) {
                    prefetchNow('viewer', loadViewerPage);
                }
            }
        });
        return () => {
            current = false;
        };
    }, [needsCheck, token]);

    useEffect(() => {
        if (loading || !token || !session || redeemedRef.current) {
            return;
        }
        redeemedRef.current = true;
        // The score opens next. The worker starts only now: started any earlier,
        // it could expire unused while the guest is still typing a name.
        prefetchNow('viewer', loadViewerPage);
        prefetchNow('pdf-worker', () => import('@/features/viewer/pdf/pdfWorker').then((m) => m.warmPdfWorker()), {
            repeat: true,
        });
        redeemShareLink(token)
            .then(({ documentId }) => navigate(`/doc/${documentId}`, { replace: true }))
            .catch(async (err: unknown) => {
                const dead = err instanceof Error && err.message === 'invalid_link';
                if (dead && createdGuestRef.current) {
                    // The link died between the check and the redeem, and the
                    // guest signed in a moment ago has no reason to exist.
                    // Best effort: a failure leaves what the race always left.
                    createdGuestRef.current = false;
                    try {
                        await requestAccountDeletion();
                        forgetLocalSession();
                        setGuestDiscarded(true);
                    } catch {
                        // Keep the session: it is a working, if pointless, guest.
                    }
                }
                redeemedRef.current = false;
                setSubmitting(false);
                setError(dead ? DEAD_LINK : 'Could not join this score. Check your connection and try again.');
            });
    }, [loading, session, token, navigate]);

    const joinAsGuest = async () => {
        const trimmed = name.trim();
        if (trimmed.length === 0) {
            setError('Enter your name so collaborators know who you are.');
            return;
        }
        if (!token || submitting || verifying) {
            return;
        }
        setCaptchaProblem(null);
        setVerifying(true);
        const wait = await captcha.waitForToken();
        setVerifying(false);
        if (!wait.ok) {
            setCaptchaProblem(wait.message);
            return;
        }
        const captchaToken = wait.token;
        setError(null);
        setSubmitting(true);
        // Again, right before the account is made: the link may have been
        // revoked or run out while the name was being typed.
        const peek = await peekShareLink(token);
        if (peek && !peek.valid) {
            setLinkCheck('dead');
            setSubmitting(false);
            return;
        }
        try {
            await signInAnonymouslyWithName(trimmed, captchaToken, attest16Gate());
            createdGuestRef.current = true;
        } catch (err) {
            setSubmitting(false);
            setError(err instanceof Error ? err.message : 'Could not join.');
            if (captcha.required) {
                // The token is spent whatever GoTrue made of the rest of the
                // request: a retry needs a new challenge, not the old proof.
                captcha.renew();
            }
        }
    };

    if (!token) {
        return null;
    }

    const shownError = error ?? (!session && linkCheck === 'dead' ? DEAD_LINK : null);
    const checking = !session && linkCheck === 'checking';
    const busy = loading || submitting || checking || (session !== null && shownError === null);
    const registered = isRegisteredSession(session) && !guestDiscarded;
    const escapeTo = registered ? '/library' : '/';
    const escapeLabel = registered ? 'Go to the library' : 'Back to home';

    return (
        <SplitBrandShell
            art={<SignInArt />}
            title="Join a shared score"
            subtitle={shownError || busy ? undefined : 'Enter your name so collaborators know who you are.'}
        >
            {shownError ? (
                <div className="text-center">
                    <ErrorText>{shownError}</ErrorText>
                    {guestDiscarded ? (
                        // The deleted guest's session is still in this tab's
                        // memory; a full load starts the next page without it.
                        <a href={escapeTo} className={`mt-3 inline-block ${linkClassName}`}>
                            {escapeLabel}
                        </a>
                    ) : (
                        <Link to={escapeTo} className={`mt-3 inline-block ${linkClassName}`}>
                            {escapeLabel}
                        </Link>
                    )}
                </div>
            ) : busy ? (
                <LoadingText className="text-center">{checking ? 'Checking the link…' : 'Joining…'}</LoadingText>
            ) : (
                <>
                    <TextField
                        id="name"
                        label="Your name"
                        value={name}
                        autoFocus
                        onChange={(e) => setName(e.target.value)}
                        onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                                void joinAsGuest();
                            }
                        }}
                        placeholder="e.g. Sharon"
                    />
                    <TurnstileField
                        key={captcha.round}
                        action="share-link-join"
                        onToken={captcha.onToken}
                        onNeedsUser={captcha.onNeedsUser}
                    />
                    <Button size="lg" onClick={() => void joinAsGuest()} disabled={verifying} className="mt-4 w-full">
                        {verifying ? 'Verifying…' : 'Join'}
                    </Button>
                    <AgreementNote variant="attest16" className="mt-2" />
                    {captchaProblem ? <ErrorText className="mt-2.5">{captchaProblem}</ErrorText> : null}
                    <p className="mt-3 text-xs text-stone-600">
                        No account needed — you can add an email later to keep your work across devices.
                    </p>
                </>
            )}
        </SplitBrandShell>
    );
};
