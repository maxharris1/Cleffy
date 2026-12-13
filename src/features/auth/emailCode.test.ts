import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
    EMAIL_CODE_LENGTH,
    EMAIL_CODE_LIFETIME_MS,
    emailCodeProblem,
    isNewEmailCodeSignUp,
    normalizeEmailCode,
} from '@/features/auth/emailCode';

const NOW = Date.parse('2026-12-13T20:00:00.000Z');

describe('normalizeEmailCode', () => {
    it('keeps digits and drops spaces and other characters', () => {
        expect(normalizeEmailCode('123 456')).toBe('123456');
        expect(normalizeEmailCode('12-34-56')).toBe('123456');
        expect(normalizeEmailCode('')).toBe('');
    });
});

describe('emailCodeProblem', () => {
    it('asks for the 6-digit code until that many digits are present', () => {
        expect(EMAIL_CODE_LENGTH).toBe(6);
        expect(emailCodeProblem('')).toBe('Enter the 6-digit code from your email.');
        expect(emailCodeProblem('12345')).toBe('Enter the 6-digit code from your email.');
        expect(emailCodeProblem('1234567')).toBe('Enter the 6-digit code from your email.');
    });

    it('accepts a 6-digit code, including one pasted with spaces', () => {
        expect(emailCodeProblem('123456')).toBeNull();
        expect(emailCodeProblem('123 456')).toBeNull();
    });
});

describe('magic link template', () => {
    const config = readFileSync(resolve(process.cwd(), 'supabase/config.toml'), 'utf8');
    const template = readFileSync(resolve(process.cwd(), 'supabase/templates/magic_link.html'), 'utf8');

    it('mails the 6-digit code the register form asks for, and keeps the sign-in link', () => {
        const section = config.slice(config.indexOf('[auth.email.template.magic_link]'));
        expect(section).toMatch(/^subject = "Your sign-in code"$/m);
        expect(section).toMatch(/^content_path = "\.\/supabase\/templates\/magic_link\.html"$/m);
        expect(template).toContain('{{ .Token }}');
        expect(template).toContain('{{ .ConfirmationURL }}');
    });
});

describe('isNewEmailCodeSignUp', () => {
    it('counts a user created for this code and confirmed when the code is accepted', () => {
        expect(
            isNewEmailCodeSignUp(
                {
                    created_at: new Date(NOW - 30 * 60_000).toISOString(),
                    email_confirmed_at: new Date(NOW).toISOString(),
                },
                NOW,
            ),
        ).toBe(true);
    });

    it('counts a user the local stack already confirmed when the code was sent', () => {
        const at = new Date(NOW - 2 * 60_000).toISOString();
        expect(isNewEmailCodeSignUp({ created_at: at, email_confirmed_at: at }, NOW)).toBe(true);
    });

    it('counts an unconfirmed user only in the moment the account was just created', () => {
        expect(
            isNewEmailCodeSignUp({ created_at: new Date(NOW - 10_000).toISOString(), email_confirmed_at: null }, NOW),
        ).toBe(true);
        expect(
            isNewEmailCodeSignUp(
                { created_at: new Date(NOW - 2 * 60_000).toISOString(), email_confirmed_at: null },
                NOW,
            ),
        ).toBe(false);
    });

    it('does not count an older account that is only signing in with a code', () => {
        const created = new Date(NOW - 2 * EMAIL_CODE_LIFETIME_MS).toISOString();
        expect(
            isNewEmailCodeSignUp({ created_at: created, email_confirmed_at: new Date(NOW).toISOString() }, NOW),
        ).toBe(false);
        expect(
            isNewEmailCodeSignUp(
                { created_at: created, email_confirmed_at: new Date(NOW - 24 * 60 * 60_000).toISOString() },
                NOW,
            ),
        ).toBe(false);
    });

    it('does not count a user with no created time', () => {
        expect(isNewEmailCodeSignUp({ email_confirmed_at: new Date(NOW).toISOString() }, NOW)).toBe(false);
    });
});
