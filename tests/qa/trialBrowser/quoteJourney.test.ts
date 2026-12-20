import type { Page } from 'playwright';
import { describe, expect, it } from 'vitest';
import type { EntitlementQuote } from '@/types/database';
import { checkOutcome, describeTrialBrowser, expectAccountPlan, serveEntitlementQuote, signIn } from './harness';

type Currency = 'usd' | 'gbp' | 'eur';
type Interval = 'month' | 'year';

/** Fixed agreement data. Expected strings derive from it, not from app code. */
type BrowserAgreementSpec = {
    currency: Currency;
    amountMinor: number;
    interval: Interval;
    taxInclusive: boolean;
};

type StoredTerms = { amount_minor: number; currency: string; renewal_interval: string; tax_inclusive: boolean };

type ObservedBrowserAgreement = {
    stored?: StoredTerms;
    account?: string[];
    library?: string[];
};

const SYMBOLS: Record<Currency, string> = { usd: '$', gbp: '£', eur: '€' };

function expectedCharge(spec: BrowserAgreementSpec): string {
    const major = spec.amountMinor % 100 === 0 ? String(spec.amountMinor / 100) : (spec.amountMinor / 100).toFixed(2);
    return `${SYMBOLS[spec.currency]}${major} a ${spec.interval} ${spec.taxInclusive ? '(VAT included)' : '+ tax'}`;
}

const accountSentence = (spec: BrowserAgreementSpec, date: string) =>
    `Your free trial ends on ${date}. We’ll charge ${expectedCharge(spec)} that day, unless you cancel first.`;

const librarySentence = (spec: BrowserAgreementSpec, date: string) =>
    `Your Teacher trial ends ${date}. Keep it and you’ll pay ${expectedCharge(spec)} then, or cancel from Account.`;

function browserQuoteMismatches(
    spec: BrowserAgreementSpec,
    date: string,
    observed: ObservedBrowserAgreement,
): string[] {
    const mismatches: string[] = [];
    if (observed.stored) {
        const want: StoredTerms = {
            amount_minor: spec.amountMinor,
            currency: spec.currency,
            renewal_interval: spec.interval,
            tax_inclusive: spec.taxInclusive,
        };
        for (const field of Object.keys(want) as (keyof StoredTerms)[]) {
            if (observed.stored[field] !== want[field]) mismatches.push(`stored:${field}`);
        }
    }
    const foreign = Object.values(SYMBOLS).filter((symbol) => symbol !== SYMBOLS[spec.currency]);
    const surfaces = [
        ['account', observed.account, accountSentence(spec, date)],
        ['library', observed.library, librarySentence(spec, date)],
    ] as const;
    for (const [surface, texts, sentence] of surfaces) {
        if (!texts) continue;
        if (texts.length !== 1) {
            mismatches.push(`${surface}:count`);
            continue;
        }
        const text = texts[0]!;
        if (!text.includes(expectedCharge(spec))) mismatches.push(`${surface}:charge`);
        if (!text.includes(` ${date}.`)) mismatches.push(`${surface}:date`);
        if (text !== sentence) mismatches.push(`${surface}:sentence`);
        if (foreign.some((symbol) => text.includes(symbol))) mismatches.push(`${surface}:foreign-symbol`);
    }
    return mismatches;
}

/** Every page load since the last check names only `allowed` charges, and the latest load names exactly `latest`. */
function chargeMismatches(
    loads: readonly (readonly string[])[],
    allowed: readonly string[],
    latest?: string,
): string[] {
    const mismatches = loads.flatMap((charges, index) =>
        charges.filter((charge) => !allowed.includes(charge)).map((charge) => `load-${index}:${charge}`),
    );
    if (latest !== undefined && JSON.stringify(loads.at(-1)) !== JSON.stringify([latest])) {
        mismatches.push('latest-load');
    }
    return mismatches;
}

const swapCurrency = (spec: BrowserAgreementSpec): BrowserAgreementSpec => ({
    ...spec,
    currency: spec.currency === 'usd' ? 'gbp' : 'usd',
});

type Scenario = {
    label: string;
    email: string;
    priceId: string;
    days: number;
    initial: BrowserAgreementSpec;
    browse: { country: string; code: string; interval: 'Monthly' | 'Annual'; price: string };
    changed: BrowserAgreementSpec;
};

// £150 matches no catalog price in any region, so a catalog lookup cannot produce it.
const SCENARIOS: readonly Scenario[] = [
    {
        label: 'monthly USD',
        email: 'qa-trial-near@cleffy.test',
        priceId: 'price_qa_teacher_monthly',
        days: 2,
        initial: { currency: 'usd', amountMinor: 1900, interval: 'month', taxInclusive: false },
        browse: { country: 'United Kingdom', code: 'GB', interval: 'Monthly', price: '£18' },
        changed: { currency: 'usd', amountMinor: 19000, interval: 'year', taxInclusive: false },
    },
    {
        label: 'annual GBP',
        email: 'qa-trial-gbp@cleffy.test',
        priceId: 'price_qa_teacher_annual',
        days: 2,
        initial: { currency: 'gbp', amountMinor: 15000, interval: 'year', taxInclusive: true },
        browse: { country: 'Germany', code: 'DE', interval: 'Annual', price: '€210' },
        changed: { currency: 'gbp', amountMinor: 1800, interval: 'month', taxInclusive: true },
    },
];

type Step = 'owner-rest' | 'account-reload' | 'region-browse' | 'library-reminder' | 'plan-change' | 'swapped-currency';

function outcomeText(scenario: Scenario, step: Step): string {
    switch (step) {
        case 'owner-rest':
            return `${scenario.label}: real local owner-rest terms match the fixed agreement`;
        case 'account-reload':
            return `${scenario.label}: real Account notice matches before and after reload`;
        case 'region-browse':
            return `${scenario.label}: real ${scenario.browse.code} browse leaves Account and Library charge unchanged`;
        case 'library-reminder':
            return `${scenario.label}: real Library reminder matches the agreed charge, interval, tax and date`;
        case 'plan-change':
            return `${scenario.label}: simulated plan-change quote via serveEntitlementQuote matches on Account and Library, stored row untouched`;
        case 'swapped-currency':
            return `${scenario.label}: captured text fails a swapped-currency agreement`;
    }
}

const STEPS: readonly Step[] = [
    'owner-rest',
    'account-reload',
    'region-browse',
    'library-reminder',
    'plan-change',
    'swapped-currency',
];

const USD_DATE = 'Dec 22';
const USD_MONTHLY_SEEN: ObservedBrowserAgreement = {
    stored: { amount_minor: 1900, currency: 'usd', renewal_interval: 'month', tax_inclusive: false },
    account: ['Your free trial ends on Dec 22. We’ll charge $19 a month + tax that day, unless you cancel first.'],
    library: ['Your Teacher trial ends Dec 22. Keep it and you’ll pay $19 a month + tax then, or cancel from Account.'],
};
const GBP_ANNUAL_SEEN: ObservedBrowserAgreement = {
    stored: { amount_minor: 15000, currency: 'gbp', renewal_interval: 'year', tax_inclusive: true },
    account: [
        'Your free trial ends on Dec 22. We’ll charge £150 a year (VAT included) that day, unless you cancel first.',
    ],
    library: [
        'Your Teacher trial ends Dec 22. Keep it and you’ll pay £150 a year (VAT included) then, or cancel from Account.',
    ],
};
const USD_ANNUAL_SEEN: ObservedBrowserAgreement = {
    account: ['Your free trial ends on Dec 22. We’ll charge $190 a year + tax that day, unless you cancel first.'],
    library: ['Your Teacher trial ends Dec 22. Keep it and you’ll pay $190 a year + tax then, or cancel from Account.'],
};
const GBP_MONTHLY_SEEN: ObservedBrowserAgreement = {
    account: [
        'Your free trial ends on Dec 22. We’ll charge £18 a month (VAT included) that day, unless you cancel first.',
    ],
    library: [
        'Your Teacher trial ends Dec 22. Keep it and you’ll pay £18 a month (VAT included) then, or cancel from Account.',
    ],
};

const [USD, GBP] = SCENARIOS as [Scenario, Scenario];

describe('quoteJourney independent oracle and redaction', () => {
    it.each([
        ['monthly USD', USD.initial, USD_MONTHLY_SEEN],
        ['annual GBP', GBP.initial, GBP_ANNUAL_SEEN],
        ['USD after plan change', USD.changed, USD_ANNUAL_SEEN],
        ['GBP after plan change', GBP.changed, GBP_MONTHLY_SEEN],
    ])('accepts the matching %s agreement', (_label, spec, seen) => {
        expect(browserQuoteMismatches(spec, USD_DATE, seen)).toEqual([]);
    });

    it('fails a swapped currency on stored terms, Account and Library', () => {
        for (const [spec, seen] of [
            [USD.initial, USD_MONTHLY_SEEN],
            [GBP.initial, GBP_ANNUAL_SEEN],
        ] as const) {
            const mismatches = browserQuoteMismatches(swapCurrency(spec), USD_DATE, seen);
            expect(mismatches).toEqual(
                expect.arrayContaining([
                    'stored:currency',
                    'account:charge',
                    'account:foreign-symbol',
                    'library:charge',
                    'library:foreign-symbol',
                ]),
            );
        }
    });

    it('fails a swapped interval, flipped tax treatment and shifted end date', () => {
        expect(browserQuoteMismatches({ ...USD.initial, interval: 'year' }, USD_DATE, USD_MONTHLY_SEEN)).toEqual(
            expect.arrayContaining(['stored:renewal_interval', 'account:charge', 'library:charge']),
        );
        expect(browserQuoteMismatches({ ...GBP.initial, taxInclusive: false }, USD_DATE, GBP_ANNUAL_SEEN)).toEqual(
            expect.arrayContaining(['stored:tax_inclusive', 'account:charge', 'library:charge']),
        );
        expect(browserQuoteMismatches(USD.initial, 'Dec 23', USD_MONTHLY_SEEN)).toEqual([
            'account:date',
            'account:sentence',
            'library:date',
            'library:sentence',
        ]);
    });

    it('fails a plan change shown with the earlier terms', () => {
        expect(browserQuoteMismatches(USD.changed, USD_DATE, { account: USD_MONTHLY_SEEN.account })).toEqual([
            'account:charge',
            'account:sentence',
        ]);
    });

    it('fails a wrong charge on any page load, including one a reload discarded', () => {
        const [gbpYear, gbpMonth] = [expectedCharge(GBP.initial), expectedCharge(GBP.changed)];
        expect(chargeMismatches([['$150 a year (VAT included)', gbpMonth]], [gbpYear, gbpMonth])).toEqual([
            'load-0:$150 a year (VAT included)',
        ]);
        expect(chargeMismatches([[gbpYear, gbpMonth]], [gbpYear, gbpMonth])).toEqual([]);
        expect(chargeMismatches([[gbpYear, '$150 a year (VAT included)'], [gbpYear]], [gbpYear], gbpYear)).toEqual([
            'load-0:$150 a year (VAT included)',
        ]);
        expect(chargeMismatches([[gbpYear], [gbpYear]], [gbpYear], gbpYear)).toEqual([]);
        expect(chargeMismatches([[gbpMonth], [gbpYear, gbpMonth]], [gbpYear, gbpMonth], gbpMonth)).toEqual([
            'latest-load',
        ]);
        expect(chargeMismatches([], [gbpYear], gbpYear)).toEqual(['latest-load']);
    });

    it('records only redacted outcomes', () => {
        for (const scenario of SCENARIOS) {
            for (const step of STEPS) expect(checkOutcome(outcomeText(scenario, step))).toBeTruthy();
        }
        expect(() => checkOutcome(`${outcomeText(USD, 'owner-rest')} for ${USD.email}`)).toThrow();
    });
});

const TIMEZONE = 'America/New_York';
const LOCALE = 'en-US';
const HOUR_MS = 3_600_000;
const TERM_HOURS = 48;
const SETTLE_MS = 20_000;
const NONE_BLOCKED = { checkout: 0, portal: 0, billing: 0, mail: 0, function: 0, external: 0 };

/** Reports each charge either surface names, tagged with its page load, as soon as it renders. */
const WATCH_CHARGES = () => {
    const load = `${performance.timeOrigin}:${Math.random()}`;
    const seen = new Set<string>();
    new MutationObserver(() => {
        const text = document.body?.textContent ?? '';
        for (const pattern of [/We’ll charge (.+?) that day/g, /you’ll pay (.+?) then/g]) {
            for (const match of text.matchAll(pattern)) {
                if (seen.has(match[1]!)) continue;
                seen.add(match[1]!);
                const report = window as unknown as {
                    cleffyChargeSeen: (load: string, charge: string) => Promise<void>;
                };
                void report.cleffyChargeSeen(load, match[1]!);
            }
        }
    }).observe(document, { subtree: true, childList: true, characterData: true });
};

/** Collects charges outside the page, so reloads and navigations keep every load's history until it is checked. */
async function watchCharges(page: Page): Promise<() => string[][]> {
    let loads = new Map<string, string[]>();
    await page.exposeFunction('cleffyChargeSeen', (load: string, charge: string) => {
        loads.set(load, [...(loads.get(load) ?? []), charge]);
    });
    await page.addInitScript(WATCH_CHARGES);
    return () => {
        const drained = [...loads.values()];
        loads = new Map();
        return drained;
    };
}

// A string, so vitest's transform leaves the import() for the Vite dev server to resolve in the page.
const OWN_TRIAL = `import('/src/lib/supabase.ts').then(async (m) => {
    const { data, error } = await m.getSupabase()
        .from('subscriptions')
        .select('price_id, amount_minor, currency, renewal_interval, tax_inclusive, current_period_end')
        .eq('status', 'trialing');
    if (error) throw new Error(error.message);
    return data;
})`;

type OwnTrialRow = StoredTerms & { price_id: string; current_period_end: string };

async function readOwnTrial(page: Page, scenario: Scenario): Promise<{ stored: StoredTerms; date: string }> {
    const rows = (await page.evaluate(OWN_TRIAL)) as OwnTrialRow[];
    expect(rows.map((row) => row.price_id)).toEqual([scenario.priceId]);
    const row = rows[0]!;
    const stored: StoredTerms = {
        amount_minor: row.amount_minor,
        currency: row.currency,
        renewal_interval: row.renewal_interval,
        tax_inclusive: row.tax_inclusive,
    };
    const end = new Date(row.current_period_end);
    const left = end.getTime() - Date.now();
    expect(left).toBeGreaterThan((TERM_HOURS - 24) * HOUR_MS);
    expect(left).toBeLessThanOrEqual(TERM_HOURS * HOUR_MS);
    const date = new Intl.DateTimeFormat(LOCALE, { month: 'short', day: 'numeric', timeZone: TIMEZONE }).format(end);
    return { stored, date };
}

async function fixLocaleAndTimezone(page: Page) {
    const cdp = await page.context().newCDPSession(page);
    const userAgent = await page.evaluate(() => navigator.userAgent);
    await cdp.send('Emulation.setTimezoneOverride', { timezoneId: TIMEZONE });
    await cdp.send('Emulation.setLocaleOverride', { locale: LOCALE });
    await cdp.send('Emulation.setUserAgentOverride', { userAgent, acceptLanguage: LOCALE });
}

const accountTexts = (page: Page) => page.getByText(/^Your (free )?trial ends on /).allTextContents();

const libraryTexts = async (page: Page) =>
    (
        await page
            .getByRole('status')
            .filter({ hasText: /^Your Teacher trial ends/ })
            .locator('p')
            .allTextContents()
    ).map((text) => text.replace(/\s+/g, ' ').trim());

async function settled(
    page: Page,
    surface: 'account' | 'library',
    spec: BrowserAgreementSpec,
    date: string,
): Promise<string[]> {
    const read = surface === 'account' ? accountTexts : libraryTexts;
    await expect
        .poll(async () => browserQuoteMismatches(spec, date, { [surface]: await read(page) }), { timeout: SETTLE_MS })
        .toEqual([]);
    return read(page);
}

async function open(page: Page, base: URL, route: '/account' | '/library', reload = false) {
    if (reload) await page.reload();
    else await page.goto(new URL(route, base).href);
    await page.waitForURL(new RegExp(`${route}$`));
}

const quoteOf = (spec: BrowserAgreementSpec): EntitlementQuote => ({
    known: true,
    amount_minor: spec.amountMinor,
    currency: spec.currency,
    interval: spec.interval,
    tax_inclusive: spec.taxInclusive,
});

describeTrialBrowser('Teacher trial quote journey', (trial) => {
    for (const scenario of SCENARIOS) {
        trial.case(
            `${scenario.label} agreement holds through Account reload, ${scenario.browse.code} browsing and a plan change`,
            async ({ page, context, stack, policy, outcome }) => {
                expect(await context.storageState()).toEqual({ cookies: [], origins: [] });
                const drainCharges = await watchCharges(page);
                await fixLocaleAndTimezone(page);
                await signIn(page, stack, scenario.email);
                const initialCharge = expectedCharge(scenario.initial);
                const changedCharge = expectedCharge(scenario.changed);
                const expectCharges = (allowed: string[], latest?: string) =>
                    expect(chargeMismatches(drainCharges(), allowed, latest)).toEqual([]);

                const { stored, date } = await readOwnTrial(page, scenario);
                expect(browserQuoteMismatches(scenario.initial, date, { stored })).toEqual([]);
                outcome(outcomeText(scenario, 'owner-rest'));

                await settled(page, 'library', scenario.initial, date);
                expectCharges([initialCharge], initialCharge);
                await open(page, stack.base, '/account');
                for (const reload of [false, true]) {
                    if (reload) await open(page, stack.base, '/account', true);
                    await expectAccountPlan(page, scenario.email, 'Teacher · trial');
                    await expect
                        .poll(() => page.getByText(/^Trial · \d+ days? left$/).allTextContents(), {
                            timeout: SETTLE_MS,
                        })
                        .toEqual([`Trial · ${scenario.days} days left`]);
                    await settled(page, 'account', scenario.initial, date);
                    expectCharges([initialCharge], initialCharge);
                }
                outcome(outcomeText(scenario, 'account-reload'));

                await page.getByRole('button', { name: 'Change plan' }).click();
                const dialog = page.getByRole('dialog', { name: 'Plans' });
                await dialog.waitFor({ timeout: SETTLE_MS });
                await dialog.getByLabel('Prices for').selectOption({ label: scenario.browse.country });
                await dialog.getByRole('button', { name: scenario.browse.interval }).click();
                await dialog.getByText(scenario.browse.price, { exact: true }).waitFor({ timeout: SETTLE_MS });
                await dialog.getByRole('button', { name: 'Close' }).click();
                await dialog.waitFor({ state: 'hidden' });
                const billingCountry = () => page.evaluate(() => localStorage.getItem('cleffy.billingCountry'));
                expect(await billingCountry()).toBe(scenario.browse.code);

                await open(page, stack.base, '/account', true);
                const browsedAccount = await settled(page, 'account', scenario.initial, date);
                expectCharges([initialCharge], initialCharge);
                await open(page, stack.base, '/library');
                await open(page, stack.base, '/library', true);
                const browsedLibrary = await settled(page, 'library', scenario.initial, date);
                expectCharges([initialCharge], initialCharge);
                outcome(outcomeText(scenario, 'region-browse'));
                outcome(outcomeText(scenario, 'library-reminder'));

                const served = await serveEntitlementQuote(page, quoteOf(scenario.changed));
                await open(page, stack.base, '/account');
                await expect.poll(() => served.get_entitlements, { timeout: SETTLE_MS }).toBeGreaterThan(0);
                await settled(page, 'account', scenario.changed, date);
                expectCharges([initialCharge, changedCharge]);
                await open(page, stack.base, '/account', true);
                const changedAccount = await settled(page, 'account', scenario.changed, date);
                expectCharges([changedCharge], changedCharge);
                await open(page, stack.base, '/library');
                await expect.poll(() => served.library_bootstrap, { timeout: SETTLE_MS }).toBeGreaterThan(0);
                await open(page, stack.base, '/library', true);
                const changedLibrary = await settled(page, 'library', scenario.changed, date);
                expectCharges([initialCharge, changedCharge], changedCharge);
                expect(await billingCountry()).toBe(scenario.browse.code);
                const untouched = await readOwnTrial(page, scenario);
                expect(untouched).toEqual({ stored, date });
                outcome(outcomeText(scenario, 'plan-change'));

                const swapped = swapCurrency(scenario.initial);
                for (const [spec, account, library] of [
                    [swapped, browsedAccount, browsedLibrary],
                    [swapCurrency(scenario.changed), changedAccount, changedLibrary],
                ] as const) {
                    expect(browserQuoteMismatches(spec, date, { account, library })).toEqual(
                        expect.arrayContaining(['account:charge', 'library:charge']),
                    );
                }
                expect(browserQuoteMismatches(swapped, date, { stored })).toContain('stored:currency');
                outcome(outcomeText(scenario, 'swapped-currency'));

                expect(policy.blocked()).toEqual(NONE_BLOCKED);
                expect(policy.blockedNames()).toEqual([]);
            },
        );
    }
});
