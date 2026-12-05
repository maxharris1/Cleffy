import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import {
    checkDeletionReauth,
    reauthMethodFor,
    type DeletionReauthPorts,
    type PasswordChallenge,
} from '../../supabase/functions/_shared/deletionReauth';

const passwordCaller = { userId: 'u1', email: 'a@example.com', method: { kind: 'password' } } as const;

const PASSWORD_REQUIRED = {
    ok: false,
    status: 400,
    code: 'password_required',
    error: 'Enter your password to confirm',
};
const REAUTH_FAILED = {
    ok: false,
    status: 403,
    code: 'reauthentication_failed',
    error: 'That password is not correct.',
};
const RATE_LIMITED = {
    ok: false,
    status: 429,
    code: 'rate_limited',
    error: 'Too many attempts. Wait a few minutes and try again.',
};
const UNAVAILABLE = {
    ok: false,
    status: 503,
    code: 'reauthentication_unavailable',
    error: 'We could not check your password just now, so nothing has been deleted. Please try again.',
};

const portReturning = (challenge: PasswordChallenge) => {
    const verifyPassword = vi.fn<DeletionReauthPorts['verifyPassword']>().mockResolvedValue(challenge);
    return { verifyPassword };
};

describe('reauthMethodFor', () => {
    it('asks a registered non-student for a password', () => {
        expect(reauthMethodFor({ isAnonymous: false, userType: null })).toEqual({ kind: 'password' });
    });

    it('asks a share-link guest for nothing', () => {
        expect(reauthMethodFor({ isAnonymous: true, userType: null })).toEqual({ kind: 'none' });
    });

    it('asks a provisioned student for nothing', () => {
        expect(reauthMethodFor({ isAnonymous: false, userType: 'student' })).toEqual({ kind: 'none' });
    });
});

describe('checkDeletionReauth', () => {
    it('requires a password when the body has none', async () => {
        const ports = portReturning({ userId: 'u1', error: null });
        expect(await checkDeletionReauth(passwordCaller, {}, ports)).toEqual(PASSWORD_REQUIRED);
        expect(ports.verifyPassword).toHaveBeenCalledTimes(0);
    });

    it('requires a password when it is the empty string', async () => {
        const ports = portReturning({ userId: 'u1', error: null });
        expect(await checkDeletionReauth(passwordCaller, { password: '' }, ports)).toEqual(PASSWORD_REQUIRED);
        expect(ports.verifyPassword).toHaveBeenCalledTimes(0);
    });

    it('treats a non-string password as missing', async () => {
        const ports = portReturning({ userId: 'u1', error: null });
        expect(await checkDeletionReauth(passwordCaller, { password: 123 }, ports)).toEqual(PASSWORD_REQUIRED);
        expect(await checkDeletionReauth(passwordCaller, { password: {} }, ports)).toEqual(PASSWORD_REQUIRED);
        expect(ports.verifyPassword).toHaveBeenCalledTimes(0);
    });

    it('requires a password when the account has no email to check it against', async () => {
        const ports = portReturning({ userId: 'u1', error: null });
        const result = await checkDeletionReauth({ ...passwordCaller, email: null }, { password: 'right-pass' }, ports);
        expect(result).toEqual(PASSWORD_REQUIRED);
        expect(ports.verifyPassword).toHaveBeenCalledTimes(0);
    });

    it('passes a whitespace password through untrimmed', async () => {
        const ports = portReturning({ userId: 'u1', error: null });
        expect(await checkDeletionReauth(passwordCaller, { password: '   ' }, ports)).toEqual({ ok: true });
        expect(ports.verifyPassword).toHaveBeenCalledTimes(1);
        expect(ports.verifyPassword).toHaveBeenCalledWith('a@example.com', '   ');
    });

    it('refuses a wrong password', async () => {
        const ports = portReturning({ userId: null, error: { status: 400 } });
        expect(await checkDeletionReauth(passwordCaller, { password: 'wrong-pass' }, ports)).toEqual(REAUTH_FAILED);
        expect(ports.verifyPassword).toHaveBeenCalledTimes(1);
    });

    it('refuses a password that signs in a different user', async () => {
        const ports = portReturning({ userId: 'u2', error: null });
        expect(await checkDeletionReauth(passwordCaller, { password: 'right-pass' }, ports)).toEqual(REAUTH_FAILED);
        expect(ports.verifyPassword).toHaveBeenCalledTimes(1);
    });

    it('accepts the right password', async () => {
        const ports = portReturning({ userId: 'u1', error: null });
        expect(await checkDeletionReauth(passwordCaller, { password: 'right-pass' }, ports)).toEqual({ ok: true });
        expect(ports.verifyPassword).toHaveBeenCalledTimes(1);
        expect(ports.verifyPassword).toHaveBeenCalledWith('a@example.com', 'right-pass');
    });

    it('answers a GoTrue rate limit with 429 even when the user id is the caller', async () => {
        const ports = portReturning({ userId: 'u1', error: { status: 429 } });
        expect(await checkDeletionReauth(passwordCaller, { password: 'right-pass' }, ports)).toEqual(RATE_LIMITED);
        expect(ports.verifyPassword).toHaveBeenCalledTimes(1);
    });

    it.each([
        ['status 500', { status: 500 }],
        ['status 0', { status: 0 }],
        ['no status', {}],
    ])('answers a GoTrue outage (%s) with 503 and keeps the GoTrue error as cause', async (_label, gotrueError) => {
        const ports = portReturning({ userId: null, error: gotrueError });
        const result = await checkDeletionReauth(passwordCaller, { password: 'right-pass' }, ports);
        expect(result).toEqual({ ...UNAVAILABLE, cause: gotrueError });
        expect(result.ok === false && 'cause' in result && result.cause).toBe(gotrueError);
        expect(ports.verifyPassword).toHaveBeenCalledTimes(1);
    });

    it('lets a guest through without checking the password they sent', async () => {
        const ports = portReturning({ userId: 'u1', error: null });
        const caller = { ...passwordCaller, method: reauthMethodFor({ isAnonymous: true, userType: null }) };
        expect(await checkDeletionReauth(caller, { password: 'right-pass' }, ports)).toEqual({ ok: true });
        expect(ports.verifyPassword).toHaveBeenCalledTimes(0);
    });

    it('lets a provisioned student through without a password check', async () => {
        const ports = portReturning({ userId: 'u1', error: null });
        const caller = { ...passwordCaller, method: reauthMethodFor({ isAnonymous: false, userType: 'student' }) };
        expect(await checkDeletionReauth(caller, {}, ports)).toEqual({ ok: true });
        expect(ports.verifyPassword).toHaveBeenCalledTimes(0);
    });
});

describe('deletionReauth.ts source', () => {
    it('has no import or re-export lines', () => {
        const source = readFileSync(resolve(process.cwd(), 'supabase/functions/_shared/deletionReauth.ts'), 'utf8');
        expect(source).not.toMatch(/^\s*import\b/m);
        expect(source).not.toMatch(/^\s*export\s.*\bfrom\b/m);
    });
});
