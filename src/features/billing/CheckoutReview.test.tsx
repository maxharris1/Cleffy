import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { CheckoutReview } from '@/features/billing/CheckoutReview';

import {
    autoRenewalConsentText,
    grantConsentText,
    preCheckoutFacts,
    purchaseTermsFor,
    trialConsentText,
    trialPreCheckoutFacts,
    WITHDRAWAL_SUMMARY,
    type PlanSlot,
} from '../../../supabase/functions/_shared/billingTerms';

const ControlledReview = ({
    slot = 'teacherMonthly',
    initialCountry = 'US',
    trialEndsOn,
    busy = false,
    error = null,
    onConfirm = vi.fn(),
    onBack = vi.fn(),
}: {
    slot?: PlanSlot;
    initialCountry?: string;
    trialEndsOn?: string | null;
    busy?: boolean;
    error?: string | null;
    onConfirm?: (consentText: string) => void;
    onBack?: () => void;
}) => {
    const [country, setCountry] = useState(initialCountry);
    return (
        <CheckoutReview
            slot={slot}
            country={country}
            onCountryChange={setCountry}
            trialEndsOn={trialEndsOn}
            onConfirm={onConfirm}
            onBack={onBack}
            busy={busy}
            error={error}
        />
    );
};

describe('CheckoutReview', () => {
    afterEach(cleanup);

    it('renders trial heading, six bullets, consent line and button for a Teacher trial', async () => {
        const user = userEvent.setup();
        const onConfirm = vi.fn();
        const endsOn = '2027-01-02';
        const terms = purchaseTermsFor('teacherMonthly', 'usd');

        render(
            <ControlledReview slot="teacherMonthly" initialCountry="US" trialEndsOn={endsOn} onConfirm={onConfirm} />,
        );

        expect(screen.getByRole('heading', { name: 'Start your Teacher trial', level: 3 })).toBeInTheDocument();

        const bullets = screen.getAllByRole('listitem').map((item) => item.textContent);
        expect(bullets).toEqual(trialPreCheckoutFacts(terms, endsOn));

        const expectedConsent = trialConsentText(terms, endsOn);
        const checkbox = screen.getByRole('checkbox', { name: expectedConsent });
        expect(checkbox).not.toBeChecked();

        const submit = screen.getByRole('button', { name: 'Continue to card details' });
        expect(submit).toBeDisabled();
        expect(screen.getByRole('button', { name: 'Back to plans' })).toBeEnabled();
        expect(screen.getByText(WITHDRAWAL_SUMMARY)).toBeInTheDocument();

        await user.click(checkbox);
        expect(submit).toBeEnabled();
        await user.click(submit);

        expect(onConfirm).toHaveBeenCalledTimes(1);
        expect(onConfirm).toHaveBeenCalledWith(expectedConsent);
    });

    it('shows card collection today and the first charge at the end of the trial', () => {
        render(<ControlledReview slot="teacherMonthly" initialCountry="US" trialEndsOn="2027-01-02" />);

        expect(screen.getByText(/charged on Jan 2\b/)).toBeInTheDocument();
        expect(screen.queryByText(/Payment is taken by Stripe on the next page/)).not.toBeInTheDocument();
        expect(
            screen.getByText('Stripe collects your card on the next page. Nothing is charged today.'),
        ).toBeInTheDocument();
    });

    it('explains that Stripe takes payment on the next page for a paid subscription', () => {
        render(<ControlledReview slot="teacherMonthly" initialCountry="US" trialEndsOn={null} />);

        expect(
            screen.getByText(
                'Payment is taken by Stripe on the next page, which shows the total including any tax before you pay.',
            ),
        ).toBeInTheDocument();
        expect(screen.queryByText(/Nothing is charged today/)).not.toBeInTheDocument();
    });

    it('re-prices trial bullets and consent to EUR (VAT included) and clears the tick on country change', async () => {
        const user = userEvent.setup();
        const onConfirm = vi.fn();
        const endsOn = '2027-01-02';

        render(
            <ControlledReview slot="teacherAnnual" initialCountry="US" trialEndsOn={endsOn} onConfirm={onConfirm} />,
        );

        await user.click(screen.getByRole('checkbox'));
        expect(screen.getByRole('button', { name: 'Continue to card details' })).toBeEnabled();

        await user.selectOptions(screen.getByLabelText('Prices for'), 'DE');

        const eurTerms = purchaseTermsFor('teacherAnnual', 'eur');
        const expectedConsent = trialConsentText(eurTerms, endsOn);
        const checkbox = screen.getByRole('checkbox', { name: expectedConsent });
        expect(checkbox).not.toBeChecked();
        expect(screen.getByRole('button', { name: 'Continue to card details' })).toBeDisabled();

        const bullets = screen.getAllByRole('listitem').map((item) => item.textContent);
        expect(bullets).toEqual(trialPreCheckoutFacts(eurTerms, endsOn));
        expect(bullets[1]).toBe(
            'Then €210 a year (VAT included), charged on Jan 2 and every year after until you cancel.',
        );

        await user.click(checkbox);
        await user.click(screen.getByRole('button', { name: 'Continue to card details' }));
        expect(onConfirm).toHaveBeenCalledWith(expectedConsent);
    });

    it('keeps the busy label unchanged in trial mode', () => {
        render(<ControlledReview slot="teacherMonthly" trialEndsOn="2027-01-02" busy />);
        expect(screen.getByRole('button', { name: 'Opening secure checkout…' })).toBeDisabled();
        expect(screen.getByRole('button', { name: 'Back to plans' })).toBeDisabled();
    });

    it('clears the tick if trialEndsOn switches to paid mode while mounted', async () => {
        const user = userEvent.setup();
        const onConfirm = vi.fn();
        const { rerender } = render(
            <CheckoutReview
                slot="teacherMonthly"
                country="US"
                onCountryChange={vi.fn()}
                trialEndsOn="2027-01-02"
                onConfirm={onConfirm}
                onBack={vi.fn()}
                busy={false}
                error={null}
            />,
        );

        await user.click(screen.getByRole('checkbox'));
        expect(screen.getByRole('button', { name: 'Continue to card details' })).toBeEnabled();

        rerender(
            <CheckoutReview
                slot="teacherMonthly"
                country="US"
                onCountryChange={vi.fn()}
                trialEndsOn={null}
                onConfirm={onConfirm}
                onBack={vi.fn()}
                busy={false}
                error={null}
            />,
        );

        expect(screen.getByRole('heading', { name: 'Review your Teacher subscription', level: 3 })).toBeInTheDocument();
        expect(screen.getByRole('checkbox')).not.toBeChecked();
        expect(screen.getByRole('button', { name: 'Continue to payment' })).toBeDisabled();
    });

    it.each([undefined, null, ''] as const)(
        'leaves paid mode unchanged when trialEndsOn is %s',
        async (trialEndsOn) => {
            const user = userEvent.setup();
            const onConfirm = vi.fn();
            const terms = purchaseTermsFor('teacherMonthly', 'usd');

            render(
                <ControlledReview
                    slot="teacherMonthly"
                    initialCountry="US"
                    trialEndsOn={trialEndsOn}
                    onConfirm={onConfirm}
                />,
            );

            expect(
                screen.getByRole('heading', { name: 'Review your Teacher subscription', level: 3 }),
            ).toBeInTheDocument();

            const bullets = screen.getAllByRole('listitem').map((item) => item.textContent);
            expect(bullets).toEqual(preCheckoutFacts(terms));

            const expectedConsent = autoRenewalConsentText(terms);
            const checkbox = screen.getByRole('checkbox', { name: expectedConsent });
            expect(checkbox).not.toBeChecked();
            expect(screen.getByRole('button', { name: 'Continue to payment' })).toBeDisabled();

            await user.click(checkbox);
            await user.click(screen.getByRole('button', { name: 'Continue to payment' }));
            expect(onConfirm).toHaveBeenCalledWith(expectedConsent);
        },
    );

    it('keep mode shows Today $0, the end date then monthly with the real price, the free-time line and Continue to payment', async () => {
        const user = userEvent.setup();
        const onConfirm = vi.fn();
        const chargeOn = '2027-06-15';

        const KeepReview = () => {
            const [slot, setSlot] = useState<PlanSlot>('teacherMonthly');
            return (
                <CheckoutReview
                    slot={slot}
                    country="US"
                    onCountryChange={vi.fn()}
                    keep={{
                        chargeOn,
                        onIntervalChange: (next) => setSlot(next === 'month' ? 'teacherMonthly' : 'teacherAnnual'),
                    }}
                    onConfirm={onConfirm}
                    onBack={vi.fn()}
                    busy={false}
                    error={null}
                />
            );
        };
        render(<KeepReview />);

        expect(screen.getByRole('heading', { name: 'Keep Teacher' })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Monthly' })).toHaveAttribute('aria-pressed', 'true');
        expect(screen.getByRole('button', { name: 'Yearly' })).toBeInTheDocument();
        expect(screen.getByText('Today').nextSibling).toHaveTextContent(/^\$0$/);
        expect(screen.getByText('Jun 15, 2027, then monthly').nextSibling).toHaveTextContent(
            purchaseTermsFor('teacherMonthly', 'usd').price,
        );
        expect(purchaseTermsFor('teacherMonthly', 'usd').price).toBe('$19');
        expect(
            screen.getByText(
                "Your free time runs to the end. No extra 14-day trial, since you've had the free months. Cancel any time before Jun 15 and nothing is charged.",
            ),
        ).toBeInTheDocument();
        expect(screen.queryByText(/14-day free trial|Free for 14 days/)).not.toBeInTheDocument();

        const cta = screen.getByRole('button', { name: 'Continue to payment' });
        expect(cta).toBeDisabled();
        const monthlyConsent = grantConsentText(purchaseTermsFor('teacherMonthly', 'usd'), chargeOn);
        await user.click(screen.getByRole('checkbox', { name: monthlyConsent }));
        await user.click(cta);
        expect(onConfirm).toHaveBeenCalledWith(monthlyConsent);

        await user.click(screen.getByRole('button', { name: 'Yearly' }));
        expect(screen.getByText('Jun 15, 2027, then yearly').nextSibling).toHaveTextContent(
            purchaseTermsFor('teacherAnnual', 'usd').price,
        );
        expect(screen.getByRole('checkbox')).not.toBeChecked();
    });
});
