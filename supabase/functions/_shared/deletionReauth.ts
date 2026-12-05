/**
 * NO imports, like passwordPolicy.ts and accountDeletion.ts: Deno loads it with
 * the `.ts` extension and vitest without.
 */

export type ReauthMethod = { kind: 'none' } | { kind: 'password' };

export interface PasswordChallenge {
    userId: string | null;
    error: { status?: number } | null;
}

export interface DeletionReauthPorts {
    verifyPassword: (email: string, password: string) => Promise<PasswordChallenge>;
}

export type DeletionReauthResult =
    | { ok: true }
    | { ok: false; status: 400; code: 'password_required'; error: 'Enter your password to confirm' }
    | { ok: false; status: 403; code: 'reauthentication_failed'; error: 'That password is not correct.' };

export const reauthMethodFor = (caller: { isAnonymous: boolean; userType: 'student' | null }): ReauthMethod => {
    if (caller.isAnonymous) return { kind: 'none' };
    if (caller.userType === 'student') return { kind: 'none' };
    return { kind: 'password' };
};

export const checkDeletionReauth = async (
    caller: { userId: string; email: string | null; method: ReauthMethod },
    body: { password?: unknown },
    ports: DeletionReauthPorts,
): Promise<DeletionReauthResult> => {
    if (caller.method.kind === 'none') return { ok: true };

    const password = typeof body.password === 'string' ? body.password : '';
    if (!caller.email || password.length === 0) {
        return { ok: false, status: 400, code: 'password_required', error: 'Enter your password to confirm' };
    }

    const challenge = await ports.verifyPassword(caller.email, password);
    if (challenge.error !== null || challenge.userId !== caller.userId) {
        return { ok: false, status: 403, code: 'reauthentication_failed', error: 'That password is not correct.' };
    }
    return { ok: true };
};
