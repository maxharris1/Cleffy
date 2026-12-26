// @vitest-environment node
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import * as clientConsentAge from '@/features/legal/consentAge';

/**
 * The country-and-birthday AgeScreen was removed in #421. These leftovers
 * are how it grows back: a client isCountryCode helper the screen used,
 * the AgeScreen module itself, or country/birth collection on self sign-up.
 */

const ROOT = process.cwd();

const SELF_SIGNUP_SURFACES = [
    'src/features/auth/RegisterPage.tsx',
    'src/features/auth/ageCheck.ts',
    'src/features/share/JoinPage.tsx',
    'src/features/share/InvitePage.tsx',
    'src/features/billing/GiftPage.tsx',
    'src/features/auth/UpgradeBanner.tsx',
] as const;

const AGE_SCREEN_COLLECTION =
    /countryOptions|consentAgeFor|isCountryCode|birthMonth|birthYear|birth month|birth year|where do you live/i;

describe('retired country-and-birthday age screen', () => {
    it('does not keep the AgeScreen module', () => {
        expect(existsSync(resolve(ROOT, 'src/features/auth/AgeScreen.tsx'))).toBe(false);
    });

    it('does not export the age-screen country-code helper from the browser consent-age mirror', () => {
        expect(
            'isCountryCode' in clientConsentAge,
            'Remove isCountryCode from src/features/legal/consentAge.ts; the browser no longer runs the country age screen. Keep the helper on the server copy.',
        ).toBe(false);
    });

    it('does not collect country or birth date on self sign-up surfaces', () => {
        const offenders = SELF_SIGNUP_SURFACES.filter((file) =>
            AGE_SCREEN_COLLECTION.test(readFileSync(resolve(ROOT, file), 'utf8')),
        );
        expect(offenders, 'Self sign-up must not restore the country/birthday age screen.').toEqual([]);
    });
});
