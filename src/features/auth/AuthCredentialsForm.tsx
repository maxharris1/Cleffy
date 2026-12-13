import { useState, type FormEvent, type InputHTMLAttributes, type ReactNode } from 'react';

import { mapAuthError } from '@/features/auth/authErrors';
import { TurnstileField } from '@/features/auth/TurnstileField';
import { useTurnstileToken } from '@/features/auth/useTurnstileToken';
import {
    PASSWORD_HINT,
    passwordProblem,
    passwordProblemMessage,
} from '../../../supabase/functions/_shared/passwordPolicy';
import { Button } from '@/ui/Button';
import { fieldClassName, fieldLabelClassName } from '@/ui/classNames';
import { ErrorText } from '@/ui/ErrorText';
import { SwapLabel } from '@/ui/SwapLabel';
import { TextField } from '@/ui/TextField';

export interface AuthCredentials {
    email: string;
    password: string;
    /**
     * The Turnstile token to hand GoTrue, or null when this build has no site
     * key — which is every build until Max sets one, and is why every
     * `onSubmit` below may ignore it and keep working.
     */
    captchaToken?: string | null;
}

interface AuthCredentialsFormProps {
    email?: boolean;
    password?: boolean;
    confirm?: boolean;
    /**
     * The password is being chosen, not typed to sign in. Sign-up sets this.
     * A confirmation field, or a password with no email, already means the same
     * thing (recovery, welcome, invite).
     */
    newPassword?: boolean;
    emailId?: string;
    passwordId?: string;
    confirmId?: string;
    passwordLabel?: string;
    submitLabel: string;
    busyLabel: string;
    /** Optional slot under the password field (e.g. forgot-password link). */
    afterPassword?: ReactNode;
    /**
     * Name this form's Turnstile action to put the "I'm human" check on it —
     * `'signup'`, `'login'`, `'password-reset'`. Cloudflare's analytics split
     * by it, so a flood is attributable to a surface.
     *
     * Inert without `VITE_TURNSTILE_SITE_KEY`: nothing renders, nothing is
     * required, and `onSubmit` receives no token. Setting it is therefore safe
     * on a form whose server side does not require a token yet, which is how
     * this ships ahead of the keys.
     */
    captchaAction?: string;
    footer?: ReactNode;
    fallbackError?: string;
    /** Turns a failed submit into the message shown; defaults to mapAuthError with fallbackError. */
    describeError?: (err: unknown) => string;
    onSubmit: (credentials: AuthCredentials) => Promise<void>;
}

interface PasswordFieldProps extends Omit<InputHTMLAttributes<HTMLInputElement>, 'className' | 'size' | 'type' | 'id'> {
    id: string;
    label: string;
    spaced?: boolean;
    visible: boolean;
    onToggle: () => void;
}

/**
 * The shared password input. The reveal control is type="button" so Enter and
 * Space change visibility and never submit the form.
 */
const PasswordField = ({ id, label, spaced = false, visible, onToggle, ...inputProps }: PasswordFieldProps) => (
    <>
        <label htmlFor={id} className={`${fieldLabelClassName}${spaced ? ' mt-4' : ''}`}>
            {label}
        </label>
        <div className="relative mt-1.5">
            <input
                {...inputProps}
                id={id}
                type={visible ? 'text' : 'password'}
                autoCapitalize="off"
                autoCorrect="off"
                spellCheck={false}
                className={fieldClassName('md', '!pr-16')}
            />
            <button
                type="button"
                aria-controls={id}
                aria-pressed={visible}
                aria-label={visible ? 'Hide password' : 'Show password'}
                onMouseDown={(event) => event.preventDefault()}
                onClick={onToggle}
                className="absolute top-1/2 right-1.5 flex h-9 min-w-11 -translate-y-1/2 cursor-pointer items-center justify-center rounded-lg px-2 text-sm font-semibold text-ink-soft hover:bg-ink/5 hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
            >
                {visible ? 'Hide' : 'Show'}
            </button>
        </div>
    </>
);

/** Single credentials form — owns validation, busy, and error chrome. */
export const AuthCredentialsForm = ({
    email = false,
    password = false,
    confirm = false,
    newPassword = false,
    emailId = 'auth-email',
    passwordId = 'auth-password',
    confirmId = 'auth-confirm',
    passwordLabel = 'Password',
    submitLabel,
    busyLabel,
    afterPassword,
    captchaAction,
    footer,
    fallbackError = 'Something went wrong.',
    describeError,
    onSubmit,
}: AuthCredentialsFormProps) => {
    const [emailValue, setEmailValue] = useState('');
    const [passwordValue, setPasswordValue] = useState('');
    const [passwordVisible, setPasswordVisible] = useState(false);
    const [confirmValue, setConfirmValue] = useState('');
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    /**
     * The widget is remounted (`captcha.renew`) after every failed submit.
     *
     * A Turnstile token is spent the moment the server redeems it, and GoTrue
     * redeems it before it decides whether the password was right — so after a
     * refused sign-in the token in hand is already dead, and retrying with it
     * would fail the captcha rather than the credential. Remounting the widget
     * is how the user gets a fresh challenge without being told to reload.
     */
    const captcha = useTurnstileToken();
    const captchaRequired = Boolean(captchaAction) && captcha.required;

    // A password is being CHOSEN (sign-up, recovery, welcome) rather than typed
    // to sign in. Only then does the policy apply: an account made under the
    // old 6-character minimum must still be able to log in. Sign-up used to
    // signal this by asking for a confirmation; it now sets newPassword.
    const choosingPassword = newPassword || confirm || (password && !email);

    const validationError = (): string | null => {
        if (email && !emailValue.includes('@')) {
            if (password && !confirm && passwordValue.length === 0) {
                return 'Enter your email and password.';
            }
            return 'Enter a valid email address.';
        }
        if (email && password && !confirm && passwordValue.length === 0) {
            return 'Enter your email and password.';
        }
        if (choosingPassword) {
            const problem = passwordProblem(passwordValue);
            if (problem) {
                return passwordProblemMessage(problem);
            }
        }
        if (confirm && passwordValue !== confirmValue) {
            return 'Passwords do not match.';
        }
        return null;
    };

    const handleSubmit = async (e: FormEvent) => {
        e.preventDefault();
        const invalid = validationError();
        if (invalid) {
            setError(invalid);
            return;
        }
        setError(null);
        setBusy(true);
        // After validation, so a form with a typo in it is not first told off
        // about the robot check.
        let captchaToken: string | null = null;
        if (captchaRequired) {
            const wait = await captcha.waitForToken();
            if (!wait.ok) {
                setError(wait.message);
                setBusy(false);
                return;
            }
            captchaToken = wait.token;
        }
        try {
            await onSubmit({ email: emailValue.trim(), password: passwordValue, captchaToken });
        } catch (err) {
            setError(describeError ? describeError(err) : mapAuthError(err, fallbackError));
            setBusy(false);
            if (captchaRequired) {
                // The token is spent whether or not the request succeeded.
                captcha.renew();
            }
        }
    };

    return (
        <>
            <form onSubmit={(e) => void handleSubmit(e)}>
                {email ? (
                    <TextField
                        id={emailId}
                        label="Email"
                        type="email"
                        autoComplete="email"
                        value={emailValue}
                        onChange={(e) => setEmailValue(e.target.value)}
                        placeholder="you@school.edu"
                    />
                ) : null}
                {password || confirm ? (
                    <PasswordField
                        id={passwordId}
                        label={passwordLabel}
                        autoComplete={choosingPassword ? 'new-password' : 'current-password'}
                        value={passwordValue}
                        onChange={(e) => setPasswordValue(e.target.value)}
                        spaced={email}
                        visible={passwordVisible}
                        onToggle={() => setPasswordVisible((visible) => !visible)}
                    />
                ) : null}
                {choosingPassword ? <p className="mt-1.5 text-xs text-stone-500">{PASSWORD_HINT}</p> : null}
                {afterPassword}
                {confirm ? (
                    <TextField
                        id={confirmId}
                        label="Confirm password"
                        type="password"
                        autoComplete="new-password"
                        value={confirmValue}
                        onChange={(e) => setConfirmValue(e.target.value)}
                        spaced
                    />
                ) : null}
                {captchaAction ? (
                    <TurnstileField
                        key={captcha.round}
                        action={captchaAction}
                        onToken={captcha.onToken}
                        onNeedsUser={captcha.onNeedsUser}
                    />
                ) : null}
                <Button type="submit" size="lg" disabled={busy} className="mt-4 w-full">
                    <SwapLabel labels={{ idle: submitLabel, busy: busyLabel }} active={busy ? 'busy' : 'idle'} />
                </Button>
                {error ? <ErrorText className="mt-2.5">{error}</ErrorText> : null}
            </form>
            {footer}
        </>
    );
};
