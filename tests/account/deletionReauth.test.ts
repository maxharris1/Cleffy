import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import {
    amrFromAccessToken,
    checkDeletionReauth,
    freshOAuthSignIn,
    reauthMethodFor,
    type DeletionReauthPorts,
    type PasswordChallenge,
} from '../../supabase/functions/_shared/deletionReauth';

const passwordCaller = {
    userId: 'u1',
    email: 'a@example.com',
    method: { kind: 'password' },
    amr: undefined,
    nowSec: 0,
} as const;

const NOW = 1_800_000_000;
const oauthAmr = (ageSec: number) => [{ method: 'oauth', timestamp: NOW - ageSec }];
const oauthCaller = (amr: unknown) =>
    ({ userId: 'u1', email: 'a@example.com', method: { kind: 'fresh_oauth' }, amr, nowSec: NOW }) as const;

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
const REAUTH_REQUIRED = {
    ok: false,
    status: 403,
    code: 'reauthentication_required',
    error: 'Sign in again to confirm it is you, then delete within 5 minutes.',
};

const portReturning = (challenge: PasswordChallenge) => {
    const verifyPassword = vi.fn<DeletionReauthPorts['verifyPassword']>().mockResolvedValue(challenge);
    return { verifyPassword };
};

describe('reauthMethodFor', () => {
    it.each([
        [['google'], 'fresh_oauth'],
        [['azure'], 'fresh_oauth'],
        [['google', 'azure'], 'fresh_oauth'],
        [['email'], 'password'],
        [['email', 'google'], 'password'],
        [[], 'password'],
        [['google', 'github'], 'password'],
    ])('asks a registered non-student with identities %j for %s', (identityProviders, kind) => {
        expect(reauthMethodFor({ isAnonymous: false, userType: null, identityProviders })).toEqual({ kind });
    });

    it('asks a share-link guest for nothing', () => {
        expect(reauthMethodFor({ isAnonymous: true, userType: null, identityProviders: [] })).toEqual({ kind: 'none' });
        expect(reauthMethodFor({ isAnonymous: true, userType: null, identityProviders: ['google'] })).toEqual({
            kind: 'none',
        });
    });

    it('asks a provisioned student for nothing', () => {
        expect(reauthMethodFor({ isAnonymous: false, userType: 'student', identityProviders: ['email'] })).toEqual({
            kind: 'none',
        });
        expect(reauthMethodFor({ isAnonymous: false, userType: 'student', identityProviders: ['google'] })).toEqual({
            kind: 'none',
        });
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
        const caller = {
            ...passwordCaller,
            method: reauthMethodFor({ isAnonymous: true, userType: null, identityProviders: [] }),
        };
        expect(await checkDeletionReauth(caller, { password: 'right-pass' }, ports)).toEqual({ ok: true });
        expect(ports.verifyPassword).toHaveBeenCalledTimes(0);
    });

    it('lets a provisioned student through without a password check', async () => {
        const ports = portReturning({ userId: 'u1', error: null });
        const caller = {
            ...passwordCaller,
            method: reauthMethodFor({ isAnonymous: false, userType: 'student', identityProviders: ['email'] }),
        };
        expect(await checkDeletionReauth(caller, {}, ports)).toEqual({ ok: true });
        expect(ports.verifyPassword).toHaveBeenCalledTimes(0);
    });
});

describe('checkDeletionReauth for a Google or Azure only account', () => {
    it.each([
        ['an oauth sign-in 0s old', oauthAmr(0)],
        ['an oauth sign-in 299s old', oauthAmr(299)],
        ['an oauth sign-in 300s old', oauthAmr(300)],
        [
            'other methods next to one fresh oauth entry',
            [{ method: 'password', timestamp: NOW - 10 }, 'x', null, { method: 'oauth', timestamp: NOW - 10 }],
        ],
    ])('accepts %s without a password', async (_label, amr) => {
        const ports = portReturning({ userId: 'u1', error: null });
        expect(await checkDeletionReauth(oauthCaller(amr), {}, ports)).toEqual({ ok: true });
        expect(ports.verifyPassword).toHaveBeenCalledTimes(0);
    });

    it.each([
        ['an oauth sign-in 301s old', oauthAmr(301)],
        ['undefined amr', undefined],
        ['null amr', null],
        ['an object amr', {}],
        ['a string amr', 'oauth'],
        ['a string timestamp', [{ method: 'oauth', timestamp: String(NOW) }]],
        ['a float timestamp', [{ method: 'oauth', timestamp: NOW - 0.5 }]],
        ['a NaN timestamp', [{ method: 'oauth', timestamp: NaN }]],
        ['a missing timestamp', [{ method: 'oauth' }]],
        ['an entry that is not an object', ['oauth']],
        ['an oauth sign-in 1s in the future', oauthAmr(-1)],
        ['an oauth sign-in 3600s in the future', oauthAmr(-3600)],
        ['a fresh password sign-in', [{ method: 'password', timestamp: NOW }]],
        ['a fresh otp sign-in', [{ method: 'otp', timestamp: NOW }]],
        ['a fresh magiclink sign-in', [{ method: 'magiclink', timestamp: NOW }]],
        ['a fresh anonymous sign-in', [{ method: 'anonymous', timestamp: NOW }]],
    ])('asks for a fresh sign-in given %s', async (_label, amr) => {
        const ports = portReturning({ userId: 'u1', error: null });
        expect(await checkDeletionReauth(oauthCaller(amr), {}, ports)).toEqual(REAUTH_REQUIRED);
        expect(ports.verifyPassword).toHaveBeenCalledTimes(0);
    });

    it('does not accept a password in place of a fresh sign-in', async () => {
        const ports = portReturning({ userId: 'u1', error: null });
        const result = await checkDeletionReauth(oauthCaller(oauthAmr(301)), { password: 'right-pass' }, ports);
        expect(result).toEqual(REAUTH_REQUIRED);
        expect(ports.verifyPassword).toHaveBeenCalledTimes(0);
    });
});

describe('checkDeletionReauth for an account with both email and Google', () => {
    const caller = {
        userId: 'u1',
        email: 'a@example.com',
        method: reauthMethodFor({ isAnonymous: false, userType: null, identityProviders: ['email', 'google'] }),
        amr: oauthAmr(10),
        nowSec: NOW,
    };

    it('still requires the password after a fresh Google sign-in', async () => {
        const ports = portReturning({ userId: 'u1', error: null });
        expect(await checkDeletionReauth(caller, {}, ports)).toEqual(PASSWORD_REQUIRED);
        expect(ports.verifyPassword).toHaveBeenCalledTimes(0);
    });

    it('accepts the right password', async () => {
        const ports = portReturning({ userId: 'u1', error: null });
        expect(await checkDeletionReauth(caller, { password: 'right-pass' }, ports)).toEqual({ ok: true });
        expect(ports.verifyPassword).toHaveBeenCalledTimes(1);
    });
});

describe('freshOAuthSignIn', () => {
    it('measures age against the given clock', () => {
        expect(freshOAuthSignIn(oauthAmr(300), NOW)).toBe(true);
        expect(freshOAuthSignIn(oauthAmr(300), NOW + 1)).toBe(false);
    });
});

const segment = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
const tokenWith = (payload: unknown) => `${segment({ alg: 'HS256', typ: 'JWT' })}.${segment(payload)}.signature`;

describe('amrFromAccessToken', () => {
    it('reads amr from the payload', () => {
        const amr = oauthAmr(10);
        expect(amrFromAccessToken(tokenWith({ sub: 'u1', amr }))).toEqual(amr);
    });

    it('decodes a UTF-8 payload whose base64url uses - or _', () => {
        const amr = oauthAmr(10);
        const payload = segment({ sub: 'u1', amr, user_metadata: { full_name: 'Zoë 🎻>>?' } });
        expect(payload).toMatch(/[-_]/);
        expect(amrFromAccessToken(`${segment({ alg: 'HS256' })}.${payload}.signature`)).toEqual(amr);
    });

    it('answers undefined when the payload has no amr', () => {
        expect(amrFromAccessToken(tokenWith({ sub: 'u1' }))).toBeUndefined();
    });

    it.each([
        ['two parts', `${segment({ alg: 'HS256' })}.${segment({ amr: [] })}`],
        ['four parts', `${tokenWith({ amr: [] })}.extra`],
        ['an empty token', ''],
        ['a payload that is not base64url', `${segment({ alg: 'HS256' })}.!!!.signature`],
        [
            'a standard base64 payload',
            `${segment({ alg: 'HS256' })}.${Buffer.from('{"amr":[]}?>>').toString('base64')}.signature`,
        ],
        [
            'a payload that is not JSON',
            `${segment({ alg: 'HS256' })}.${Buffer.from('not json').toString('base64url')}.signature`,
        ],
        ['a payload that is JSON null', `${segment({ alg: 'HS256' })}.${segment(null)}.signature`],
        ['a payload that is a JSON array', `${segment({ alg: 'HS256' })}.${segment([{ amr: [] }])}.signature`],
        ['a payload that is a JSON string', `${segment({ alg: 'HS256' })}.${segment('amr')}.signature`],
    ])('answers undefined for %s', (_label, token) => {
        expect(amrFromAccessToken(token)).toBeUndefined();
    });
});

describe('deletionReauth.ts source', () => {
    it('has no import or re-export lines', () => {
        const source = readFileSync(resolve(process.cwd(), 'supabase/functions/_shared/deletionReauth.ts'), 'utf8');
        expect(source).not.toMatch(/^\s*import\b/m);
        expect(source).not.toMatch(/^\s*export\s.*\bfrom\b/m);
    });
});
