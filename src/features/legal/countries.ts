import { COUNTRY_CODES } from '@/lib/isoCountryCodes';

/**
 * Countries for the add-student form: every ISO 3166-1 alpha-2 code, named in
 * the reader's language by Intl.DisplayNames.
 *
 * Only the code is ever kept (on the roster row); the name is for the eye.
 */
export { COUNTRY_CODES };

export interface CountryOption {
    code: string;
    name: string;
}

const displayNames = (locale?: string): Intl.DisplayNames | null => {
    try {
        return new Intl.DisplayNames(locale ? [locale] : undefined, { type: 'region' });
    } catch {
        return null;
    }
};

/** A code's name in the reader's language, or the code itself where the runtime has none. */
export const countryName = (code: string, locale?: string): string => displayNames(locale)?.of(code) ?? code;

/** Every country, alphabetical in the reader's language. */
export const countryOptions = (locale?: string): CountryOption[] => {
    const names = displayNames(locale);
    return COUNTRY_CODES.map((code) => ({ code, name: names?.of(code) ?? code })).sort((a, b) =>
        a.name.localeCompare(b.name, locale),
    );
};
