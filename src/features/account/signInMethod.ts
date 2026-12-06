import type { User } from '@supabase/supabase-js';

import {
    type FreshOAuthProvider,
    signsInOnlyWithGoogleOrAzure,
} from '../../../supabase/functions/_shared/deletionReauth';

export type SignInMethod = { kind: 'password' } | { kind: 'oauth'; providers: readonly FreshOAuthProvider[] };

export const signInMethodOf = (user: Pick<User, 'identities'>): SignInMethod => {
    const providers = (user.identities ?? []).map((identity) => identity.provider);
    return signsInOnlyWithGoogleOrAzure(providers) ? { kind: 'oauth', providers } : { kind: 'password' };
};

const PROVIDER_LABELS: Record<FreshOAuthProvider, string> = { google: 'Google', azure: 'Microsoft' };

export const providerLabelOf = (providers: readonly FreshOAuthProvider[]): string =>
    [...new Set(providers.map((provider) => PROVIDER_LABELS[provider]))].join(' or ');
