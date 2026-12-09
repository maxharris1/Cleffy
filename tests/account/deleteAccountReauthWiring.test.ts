import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

/**
 * delete-account is a Deno entry point vitest cannot load, so this pins how it
 * binds the reauth gate that deletionReauth.test.ts drives.
 */
const source = readFileSync(resolve(process.cwd(), 'supabase/functions/delete-account/index.ts'), 'utf8');

const at = (needle: string) => {
    const index = source.indexOf(needle);
    expect(index, needle).toBeGreaterThan(-1);
    return index;
};

describe('delete-account reauth wiring', () => {
    it('runs the gate after the DELETE confirmation and before deleteAccount, outside the 502 try', () => {
        const confirmation = at("code: 'confirmation_required'");
        const gate = at('checkDeletionReauth(');
        const deletion = at('deleteAccount(');
        const unexpectedTry = source.lastIndexOf('try {', deletion);

        expect(confirmation).toBeLessThan(gate);
        expect(gate).toBeLessThan(deletion);
        expect(gate).toBeLessThan(unexpectedTry);
        expect(source).toContain('method: reauthMethodFor(caller)');
    });

    it('gives the gate the identity providers GoTrue reports for the user', () => {
        expect(source).toContain('identityProviders: (user.identities ?? []).map((identity) => identity.provider)');
    });

    it('reads amr from the same bearer token getUser() verified', () => {
        expect(source).toContain('global: { headers: { Authorization: authHeader } }');
        const amr = at("amr: amrFromAccessToken(authHeader.slice('Bearer '.length))");
        expect(at('auth.getUser()')).toBeLessThan(amr);
        expect(amr).toBeLessThan(at('deleteAccount('));
    });

    it('gives the gate the current time in whole seconds', () => {
        expect(source).toContain('nowSec: Math.floor(Date.now() / 1000)');
    });

    it('answers a refusal with its error and code, logging the GoTrue outage', () => {
        expect(source).toContain('return jsonResponse({ error: reauth.error, code: reauth.code }, reauth.status);');
        expect(source).toContain("logError(FN, reauth.cause, { code: 'reauthentication_unavailable'");
    });

    it('verifies the password on its own anon client, never with the caller token', () => {
        expect(source.split('signInWithPassword').length - 1).toBe(1);
        expect(source).toContain('signInWithPassword({ email, password })');
        expect(source).toContain('error ? null : (data.user?.id ?? null)');

        const closure = source.slice(at('verifyPassword:'), at('signInWithPassword'));
        expect(closure).toContain('createClient(supabaseUrl, anonKey, {');
        expect(closure).toContain('persistSession: false, autoRefreshToken: false');
        expect(closure).not.toContain('global:');
        expect(closure).not.toContain('Authorization');
    });

    it('signs the verifier out locally, ignoring failure, before deleteAccount', () => {
        const signOut = at("signOut({ scope: 'local' }).catch(() => undefined)");
        expect(at('checkDeletionReauth(')).toBeLessThan(signOut);
        expect(signOut).toBeLessThan(at('deleteAccount('));
    });

    it('keeps the per-user rate limit answer without a code', () => {
        expect(source).toContain(
            "jsonResponse({ error: 'Too many attempts', retryAfterSec: rate.retryAfterSec }, 429)",
        );
    });

    it('leaves the reauth rules to the gate module', () => {
        expect(source).not.toContain('That password is not correct.');
        expect(source).not.toContain('Enter your password to confirm');
    });
});
