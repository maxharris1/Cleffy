import { Link, useNavigate } from 'react-router';

import { AuthCredentialsForm } from '@/features/auth/AuthCredentialsForm';
import { RequireRegistered } from '@/features/auth/AuthGates';
import { updatePassword } from '@/features/auth/session';
import { SignInArt } from '@/features/marketing/SignInArt';
import { SplitBrandShell } from '@/ui/BrandShell';
import { formNoteClassName, formNoteLinkClassName } from '@/ui/classNames';

/**
 * Recovery links land here with hash tokens. useSession hydrates the recovery
 * session; RequireRegistered waits for that before showing the form.
 */
export const UpdatePasswordPage = () => (
    <RequireRegistered fallback="/login">{() => <UpdatePasswordForm />}</RequireRegistered>
);

const UpdatePasswordForm = () => {
    const navigate = useNavigate();

    return (
        <SplitBrandShell
            art={<SignInArt />}
            title="Set a new password"
            subtitle="Choose a password for your Cleffy account."
        >
            <AuthCredentialsForm
                password
                confirm
                passwordId="update-password"
                confirmId="update-confirm"
                passwordLabel="New password"
                submitLabel="Update password"
                busyLabel="Saving…"
                fallbackError="Could not update password."
                footer={
                    <p className={`mt-6 ${formNoteClassName}`}>
                        <Link to="/library" className={formNoteLinkClassName}>
                            Skip to library
                        </Link>
                    </p>
                }
                onSubmit={async ({ password }) => {
                    await updatePassword(password);
                    navigate('/library', { replace: true });
                }}
            />
        </SplitBrandShell>
    );
};
