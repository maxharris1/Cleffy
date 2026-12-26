-- Checkout consent captures one session and cannot describe later plan changes.
-- All four fields stay null until a future writer records the current terms.
alter table public.subscriptions
    add column if not exists amount_minor integer check (amount_minor >= 0),
    add column if not exists currency text check (currency in ('usd', 'eur', 'gbp')),
    add column if not exists renewal_interval text check (renewal_interval in ('month', 'year')),
    add column if not exists tax_inclusive boolean,
    drop constraint if exists subscriptions_terms_all_or_none,
    add constraint subscriptions_terms_all_or_none
        check (num_nonnulls(amount_minor, currency, renewal_interval, tax_inclusive) in (0, 4));
