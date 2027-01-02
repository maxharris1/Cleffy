import { cleanup, render, screen, within } from '@testing-library/react';
import type { ComponentType } from 'react';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AppRoutes } from '@/app/routes';
import { sendsToAnthropic } from '@/features/legal/aiFeatures';
import {
    CHILDREN_NOTICE,
    COPYRIGHT_POLICY,
    LEGAL_DOCUMENTS,
    LEGAL_DOCUMENTS_ARE_DRAFTS,
    LEGAL_ENTITY,
    LEGAL_PATHS,
    LEGAL_VERSIONS,
    PRIVACY_POLICY,
    REFUND_POLICY,
    TERMS_OF_SERVICE,
    legalText,
    type LegalDocument,
} from '@/features/legal/legalContent';
import { LegalLinks } from '@/features/legal/LegalLinks';
import {
    ChildrenPrivacyPage,
    CopyrightPolicyPage,
    PrivacyPage,
    RefundPolicyPage,
    TermsPage,
} from '@/features/legal/LegalPage';
import { LEGAL_DOCUMENT_IDS } from '@/features/legal/legalVersions';
import { ReportContentPage } from '@/features/moderation/ReportContentPage';
import type * as FeaturesModule from '@/lib/features';
import { AnnotationStore } from '@/sync/annotationStore';
import { ScribblerDb } from '@/sync/db';
import { clearCloudAnnotationData } from '@/sync/signOutSync';
import type { Annotation } from '@/types/models';

const sectionText = (doc: LegalDocument, id: string): string => {
    const section = doc.sections.find((candidate) => candidate.id === id);
    return section ? legalText({ sections: [section] }) : '';
};

const CLOUD_DOC = 'c0ffee00-0000-4000-8000-0000000000aa';
const DEVICE_DOC = 'local-0123456789abcdef';

const unsyncedMark = (id: string, docId: string): Annotation => ({
    id,
    docId,
    page: 0,
    kind: 'stroke',
    color: '#111111',
    payload: { pts: [0.1, 0.1, 0.5], w: 0.005 },
    createdBy: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    deletedAt: null,
    seq: 0,
});

describe('legal content', () => {
    it.each(LEGAL_DOCUMENT_IDS.map((id) => [id, LEGAL_DOCUMENTS[id]] as const))(
        '%s has unique, linkable section ids and names the operator and a way to reach us',
        (id, doc) => {
            expect(doc.id).toBe(id);
            const ids = doc.sections.map((section) => section.id);
            expect(new Set(ids).size).toBe(ids.length);
            for (const sectionId of ids) {
                expect(sectionId).toMatch(/^[a-z][a-z-]*$/);
            }
            const text = `${doc.summary}\n${legalText(doc)}`;
            expect(text).toContain(LEGAL_ENTITY.name);
            expect(text).toMatch(/support@cleffy\.io|legal@cleffy\.io/);
            expect(text).not.toMatch(/TODO|TBD|lorem/i);
        },
    );

    it('names Cleffy LLC with its New York address as the operator', () => {
        expect(LEGAL_ENTITY.name).toBe('Cleffy LLC');
        expect(LEGAL_ENTITY.postalAddress).toBe('245 East 37th Street, Apt 3E, New York, NY 10016, USA');
        expect(LEGAL_ENTITY.emails).toEqual({
            legal: 'legal@cleffy.io',
            privacy: 'privacy@cleffy.io',
            support: 'support@cleffy.io',
        });
        for (const doc of [PRIVACY_POLICY, TERMS_OF_SERVICE]) {
            expect(legalText(doc)).toContain(LEGAL_ENTITY.postalAddress);
        }
    });

    it('publishes the documents as final, keeping counsel’s placeholders in source', () => {
        expect(LEGAL_DOCUMENTS_ARE_DRAFTS).toBe(false);
        for (const doc of [PRIVACY_POLICY, CHILDREN_NOTICE, TERMS_OF_SERVICE, REFUND_POLICY, COPYRIGHT_POLICY]) {
            const placeholders = doc.sections.flatMap((section) =>
                section.blocks.filter((block) => block.kind === 'placeholder'),
            );
            expect(placeholders.length, doc.id).toBeGreaterThan(0);
        }
    });

    it('names every processor the code actually sends data to', () => {
        const text = legalText(PRIVACY_POLICY);
        for (const processor of ['Supabase', 'Vercel', 'Stripe', 'Resend', 'Sentry', 'Cloudflare']) {
            expect(text).toContain(processor);
        }
    });

    it('does not mention Anthropic while smart import is off', () => {
        // The test build sets no VITE_FEATURE_* variable, as production does
        // at launch: smart import, fingering and play-along are all off.
        expect(sendsToAnthropic).toBe(false);
        for (const id of LEGAL_DOCUMENT_IDS) {
            expect(legalText(LEGAL_DOCUMENTS[id]), id).not.toMatch(/Anthropic|Claude/);
        }
    });

    it('describes only the AI features this build ships', () => {
        const text = legalText(PRIVACY_POLICY);
        expect(text).not.toContain('Smart import');
        expect(text).not.toContain('Fingering suggestions');
        expect(text).not.toContain('Play-along');
        expect(text).not.toContain('Google Cloud');
        expect(PRIVACY_POLICY.sections.map((section) => section.id)).not.toContain('ai');
        expect(TERMS_OF_SERVICE.sections.map((section) => section.id)).not.toContain('ai-features');
    });

    it('names the confirmed hosting region', () => {
        expect(LEGAL_ENTITY.dataRegion).toBe('United States (AWS us-west-2, Oregon)');
        expect(legalText(PRIVACY_POLICY)).toContain(
            'hosted on Amazon Web Services in the United States (AWS us-west-2, Oregon)',
        );
    });

    it('states the retention periods the product decided', () => {
        const text = sectionText(PRIVACY_POLICY, 'retention');
        expect(text).toMatch(/Archived student accounts are deleted 12 months after/);
        expect(text).toMatch(/Guest profiles .* are deleted after 90 days/);
        expect(text).toMatch(/kept for 24 months/);
        expect(text).toMatch(/deleted 30 days after its contract ends/);
    });

    it('states the district deletion as the retention job does it (decisions item 1)', () => {
        // contract_ends_at (#61) set from the contract or the Stripe end date;
        // the purge (#64): a 14-day export notice, soft then hard delete, and
        // a null end date never purges.
        const privacy = sectionText(PRIVACY_POLICY, 'retention');
        expect(privacy).toMatch(/the end date in its contract, or the day its subscription ends or is cancelled/);
        expect(privacy).toMatch(/At least 14 days before, we email the account owner so the school can export/);
        expect(privacy).toMatch(/takes the data out of use first, then erases it/);
        expect(privacy).toMatch(/no end date, nothing is deleted automatically/);
        const addendum = sectionText(TERMS_OF_SERVICE, 'school-addendum');
        expect(addendum).toMatch(/we delete its data 30 days later/);
        expect(addendum).toMatch(/At least 14 days before, we email the school’s account owner/);
    });

    it('states 16+ self-registration via confirmation without collecting country or birth date', () => {
        for (const text of [sectionText(PRIVACY_POLICY, 'children'), sectionText(TERMS_OF_SERVICE, 'accounts')]) {
            expect(text).toMatch(/16 or older/);
            expect(text).toMatch(/confirm/);
            expect(text).not.toMatch(/country you choose|ask your country|birth (month|year)/i);
        }
    });

    it('says under-13s cannot have accounts and points to the children’s notice, keeping the DRAFT notes in source for counsel', () => {
        const privacy = PRIVACY_POLICY.sections.find((section) => section.id === 'children');
        const privacyText = sectionText(PRIVACY_POLICY, 'children');
        expect(privacyText).toMatch(/^Cleffy accounts are not available to children under 13\./m);
        expect(privacyText).not.toMatch(/not directed at children/);
        expect(privacyText).toMatch(/See our Children’s Privacy Notice/);
        expect(privacy?.blocks).toContainEqual({
            kind: 'placeholder',
            text: 'DRAFT — under-13 wording awaiting legal review.',
        });

        const teachers = TERMS_OF_SERVICE.sections.find((section) => section.id === 'teachers');
        expect(sectionText(TERMS_OF_SERVICE, 'teachers')).toMatch(
            /Students under the minimum age may not have accounts or join as guests\. You may show them scores on your own screen\. Don’t use Cleffy to collect information from them\./,
        );
        expect(teachers?.blocks).toContainEqual({
            kind: 'placeholder',
            text: 'DRAFT — teacher clause awaiting legal review.',
        });
    });

    it('mentions no view link on any public page while view links are off', () => {
        for (const id of LEGAL_DOCUMENT_IDS) {
            const doc = LEGAL_DOCUMENTS[id];
            expect(`${doc.summary}\n${legalText(doc)}`, id).not.toMatch(/view link/i);
        }
    });

    it('never says presence shows an email address', () => {
        const text = sectionText(PRIVACY_POLICY, 'who-can-see');
        expect(text).toMatch(/email addresses are never shown/);
        expect(text).not.toMatch(/your email address if you have not set one/);
        // The fallbacks are the ones #64's safePresenceName() uses, never an address.
        expect(text).toMatch(/shown as “Collaborator”, or “Guest” for a guest/);
    });

    it('has no document that lets presence fall back to an email address', () => {
        // Presence is what other viewers of a score see. dev's single
        // legalContent.ts said it showed "your email address if you have not
        // set one"; no policy may say that again, whichever file the text
        // moves to.
        for (const [id, doc] of Object.entries(LEGAL_DOCUMENTS)) {
            const sentences = legalText(doc)
                .split(/(?<=[.;])\s+|\n/)
                .filter((sentence) => /see each other|viewing it|presence/i.test(sentence));
            for (const sentence of sentences) {
                expect(sentence, id).not.toMatch(/email address(?!es are never shown)/i);
            }
        }
    });

    it('describes sign-out as session.ts and signOutSync.ts do it', async () => {
        // The behaviour the paragraph must describe, run for real: an unsynced
        // change on a cloud score does not survive sign-out's clear; one on a
        // file opened from the device does.
        const db = new ScribblerDb(`legal-sign-out-${crypto.randomUUID()}`);
        await new AnnotationStore(db, CLOUD_DOC).create(unsyncedMark('cloud-mark', CLOUD_DOC));
        await new AnnotationStore(db, DEVICE_DOC).create(unsyncedMark('device-mark', DEVICE_DOC));
        await clearCloudAnnotationData(db);
        expect((await db.ops.toArray()).map((op) => op.annotationId)).toEqual(['device-mark']);
        expect((await db.annotations.toArray()).map((row) => row.id)).toEqual(['device-mark']);
        db.close();

        // So the policy must not promise unsynced work survives: signOut()
        // clears it after syncBeforeSignOut uploads what it can and
        // useGuardedSignOut warns about the rest.
        const text = sectionText(PRIVACY_POLICY, 'device-storage');
        expect(text).toMatch(/Signing out first uploads any markings and changes that have not finished syncing/);
        expect(text).toMatch(/tells you before going ahead, and if you sign out anyway they are lost/);
        expect(text).toMatch(/the device’s copy of your markings/);
        expect(text).toMatch(/Markings on files you opened from your device without uploading them stay/);
        expect(text).not.toMatch(/are kept, so no work is lost/);
    });

    it('explains what account deletion does, matching delete-account', () => {
        const text = sectionText(PRIVACY_POLICY, 'deleting');
        expect(text).toMatch(/subscription is cancelled/);
        expect(text).toMatch(/Student accounts you created are deleted/);
        expect(text).toMatch(/stay there, no longer attributed to you/);
        expect(text).toMatch(/cannot be undone/);
        // Guests delete themselves too (ShareDialog → delete-account's guest path).
        expect(text).toMatch(/delete that guest profile from the score’s Sharing panel/);
    });
});

describe('the refund policy', () => {
    it('gives everyone a full refund within 14 days of their first charge, with no waiver', () => {
        const text = sectionText(REFUND_POLICY, 'fourteen-days');
        expect(text).toMatch(/Wherever you live/);
        expect(text).toMatch(/full refund within 14 days of your first charge/);
        expect(text).toMatch(/do not lose this right by using/);
        expect(legalText(REFUND_POLICY)).toMatch(/We do not ask you to give up this right/);
    });

    it('uses "first charge" instead of "first purchase" or "first subscribed" in refund policy and terms', () => {
        for (const doc of [REFUND_POLICY, TERMS_OF_SERVICE]) {
            const text = legalText(doc);
            expect(text, doc.id).not.toMatch(/first purchase|first subscribed/i);
        }
        expect(sectionText(TERMS_OF_SERVICE, 'plans-and-billing')).toMatch(/14 days of your first charge/);
    });

    it('carries the EU/UK withdrawal information and the model withdrawal form', () => {
        expect(sectionText(REFUND_POLICY, 'withdrawal')).toMatch(
            /You have the right to withdraw from this contract within 14 days without giving any reason/,
        );
        expect(sectionText(REFUND_POLICY, 'effects-of-withdrawal')).toMatch(/not later than 14 days/);
        const annex = REFUND_POLICY.sections.find((section) => section.id === 'model-withdrawal-form');
        expect(annex?.heading).toBe('Annex A — Model withdrawal form');
        const form = annex?.blocks.find((block) => block.kind === 'form');
        expect(form?.kind === 'form' ? form.lines[0] : '').toBe(
            `To: ${LEGAL_ENTITY.name}, ${LEGAL_ENTITY.postalAddress}, ${LEGAL_ENTITY.emails.support}`,
        );
    });

    it('is what the terms point to', () => {
        expect(sectionText(TERMS_OF_SERVICE, 'plans-and-billing')).toMatch(/full refund within 14 days/);
        expect(sectionText(TERMS_OF_SERVICE, 'plans-and-billing')).not.toMatch(/payments are not refundable/);
    });
});

describe('the terms', () => {
    it('include the School Use Addendum', () => {
        const text = sectionText(TERMS_OF_SERVICE, 'school-addendum');
        expect(text).toMatch(/School Use Addendum/);
        expect(text).toMatch(/order form/);
        expect(text).toMatch(/FERPA/);
        expect(text).toMatch(/30 days later/);
    });
});

describe('the copyright and content policy', () => {
    it('covers the DMCA notice, counter-notice and repeat-infringer rules, and the DSA contact point', () => {
        expect(sectionText(COPYRIGHT_POLICY, 'dmca-notice')).toMatch(/under penalty of perjury/);
        expect(sectionText(COPYRIGHT_POLICY, 'counter-notice')).toMatch(/10 to 14 business days/);
        expect(sectionText(COPYRIGHT_POLICY, 'repeat-infringers')).toMatch(/3 strikes within 12 months/);
        expect(sectionText(COPYRIGHT_POLICY, 'what-we-do')).toMatch(/statement of reasons/);
        expect(sectionText(COPYRIGHT_POLICY, 'contact-points')).toMatch(/single point of contact/);
        expect(COPYRIGHT_POLICY.action).toEqual({ label: 'Report content', to: '/report' });
    });
});

describe('LegalPage', () => {
    afterEach(cleanup);

    it('renders the privacy policy with its version, a contents list and mailto links', () => {
        render(
            <MemoryRouter>
                <PrivacyPage />
            </MemoryRouter>,
        );
        expect(screen.getByRole('heading', { level: 1, name: 'Privacy Policy' })).toBeInTheDocument();
        expect(screen.getByText(new RegExp(`Version ${LEGAL_VERSIONS.privacy}`))).toBeInTheDocument();
        const contents = screen.getByRole('navigation', { name: 'Contents' });
        expect(within(contents).getByRole('link', { name: 'How long we keep information' })).toHaveAttribute(
            'href',
            '#retention',
        );
        const mailto = screen.getAllByRole('link', { name: LEGAL_ENTITY.emails.privacy });
        expect(mailto[0]).toHaveAttribute('href', `mailto:${LEGAL_ENTITY.emails.privacy}`);
        expect(screen.queryByText(/Placeholder — awaiting legal review/)).not.toBeInTheDocument();
    });

    it('names Cloudflare Turnstile and links its privacy addendum', () => {
        render(
            <MemoryRouter>
                <PrivacyPage />
            </MemoryRouter>,
        );
        const addendum = screen.getByRole('link', { name: 'https://www.cloudflare.com/turnstile-privacy-policy/' });
        expect(addendum).toHaveAttribute('href', 'https://www.cloudflare.com/turnstile-privacy-policy/');
        // The full stop after the URL stays text, not part of the link.
        expect(addendum.closest('li')).toHaveTextContent(
            /Cloudflare, Inc\. \(Turnstile\).*turnstile-privacy-policy\/\.$/,
        );
    });

    it.each([
        [TermsPage, 'Terms of Service', 'terms'],
        [RefundPolicyPage, 'Refund Policy', 'refunds'],
        [CopyrightPolicyPage, 'Copyright and Content Policy', 'copyright'],
        [ChildrenPrivacyPage, 'Children’s Privacy Notice', 'children'],
    ] as const)('renders %#: %s, linking to the other policies', (Page, title, current) => {
        render(
            <MemoryRouter>
                <Page />
            </MemoryRouter>,
        );
        expect(screen.getByRole('heading', { level: 1, name: title })).toBeInTheDocument();
        const nav = screen.getByRole('navigation', { name: 'Policies' });
        expect(within(nav).getByText(LEGAL_DOCUMENTS[current].shortTitle)).toHaveAttribute('aria-current', 'page');
        const hrefs = within(nav)
            .getAllByRole('link')
            .map((link) => link.getAttribute('href'));
        expect(hrefs).toHaveLength(LEGAL_DOCUMENT_IDS.length - 1);
        expect(new Set([...hrefs, LEGAL_PATHS[current]])).toEqual(
            new Set(['/privacy', '/children-privacy', '/terms', '/refunds', '/copyright']),
        );
    });

    it('serves the children’s privacy notice at /children-privacy', async () => {
        // Through the app's own routes, so dropping the route fails here too.
        render(
            <MemoryRouter initialEntries={['/children-privacy']}>
                <AppRoutes />
            </MemoryRouter>,
        );
        expect(await screen.findByRole('heading', { level: 1, name: 'Children’s Privacy Notice' })).toBeInTheDocument();
        expect(screen.getByText(new RegExp(`Version ${LEGAL_VERSIONS.children}$`))).toBeInTheDocument();
        expect(screen.queryByText(/DRAFT — awaiting legal review\. Not in effect\./)).not.toBeInTheDocument();
    });

    it('lists the children’s privacy notice in the footer, after Privacy', () => {
        render(
            <MemoryRouter>
                <LegalLinks />
            </MemoryRouter>,
        );
        const links = screen.getAllByRole('link');
        const children = screen.getByRole('link', { name: 'Children’s privacy' });
        expect(children).toHaveAttribute('href', '/children-privacy');
        expect(links.indexOf(children)).toBe(links.indexOf(screen.getByRole('link', { name: 'Privacy' })) + 1);
    });

    it('offers the report form from the copyright policy', () => {
        render(
            <MemoryRouter>
                <CopyrightPolicyPage />
            </MemoryRouter>,
        );
        expect(screen.getByRole('link', { name: 'Report content' })).toHaveAttribute('href', '/report');
    });
});

const loadWithShareV2 = async (shareV2: boolean) => {
    vi.resetModules();
    vi.doMock('@/lib/features', async (importOriginal) => {
        const actual = await importOriginal<typeof FeaturesModule>();
        return { features: { ...actual.features, shareV2 } };
    });
    const [router, routes, content] = await Promise.all([
        import('react-router'),
        import('@/app/routes'),
        import('@/features/legal/legalContent'),
    ]);
    return { MemoryRouter: router.MemoryRouter, AppRoutes: routes.AppRoutes, ...content };
};

describe.each([false, true])('the published legal pages, Share v2 %s', (shareV2) => {
    afterEach(() => {
        cleanup();
        vi.doUnmock('@/lib/features');
        vi.resetModules();
    });

    it.each(LEGAL_DOCUMENT_IDS)('%s shows no draft banner, no placeholder and an unsuffixed version', async (id) => {
        const app = await loadWithShareV2(shareV2);
        const doc = app.LEGAL_DOCUMENTS[id];
        render(
            <app.MemoryRouter initialEntries={[LEGAL_PATHS[id]]}>
                <app.AppRoutes />
            </app.MemoryRouter>,
        );
        expect(await screen.findByRole('heading', { level: 1, name: doc.title })).toBeInTheDocument();
        expect(app.LEGAL_VERSIONS[id]).toMatch(/^\d{4}-\d{2}-\d{2}$/);
        expect(screen.getByText(new RegExp(`Version ${app.LEGAL_VERSIONS[id]}$`))).toBeInTheDocument();
        expect(screen.queryByRole('note')).not.toBeInTheDocument();
        const page = document.body.textContent ?? '';
        expect(page).not.toContain('Draft: this document is awaiting final legal review');
        expect(page).not.toContain('Placeholder — awaiting legal review');
        const placeholders = doc.sections.flatMap((section) =>
            section.blocks.flatMap((block) => (block.kind === 'placeholder' ? [block.text] : [])),
        );
        expect(placeholders.length).toBeGreaterThan(0);
        for (const text of placeholders) {
            expect(page).not.toContain(text);
        }
    });
});

describe('counsel’s placeholders with Share v2 on', () => {
    afterEach(() => {
        vi.doUnmock('@/lib/features');
        vi.resetModules();
    });

    it('number 17 across the five documents, so the page checks above cover every one', async () => {
        const { LEGAL_DOCUMENTS } = await loadWithShareV2(true);
        const count = LEGAL_DOCUMENT_IDS.flatMap((id) =>
            LEGAL_DOCUMENTS[id].sections.flatMap((section) =>
                section.blocks.filter((block) => block.kind === 'placeholder'),
            ),
        ).length;
        expect(count).toBe(17);
    });
});

describe('legal page headings', () => {
    afterEach(cleanup);

    const headingsIn = (selector: string, Page: ComponentType) => {
        const { container } = render(
            <MemoryRouter>
                <Page />
            </MemoryRouter>,
        );
        return [...container.querySelectorAll(selector)];
    };

    it.each([
        ['privacy', PrivacyPage],
        ['children’s privacy', ChildrenPrivacyPage],
        ['terms', TermsPage],
        ['refund', RefundPolicyPage],
        ['copyright', CopyrightPolicyPage],
    ])('sets every %s heading in the display face', (_name, Page) => {
        const headings = headingsIn('article :is(h1,h2,h3)', Page);
        expect(headings.length).toBeGreaterThan(0);
        for (const heading of headings) {
            expect(heading).toHaveClass('font-display');
        }
    });

    it('has subheadings on the privacy policy', () => {
        expect(headingsIn('article h3', PrivacyPage).length).toBeGreaterThan(0);
    });

    it('sets every report form heading in the display face', () => {
        const headings = headingsIn('main :is(h1,h2,h3)', ReportContentPage);
        expect(headings.length).toBeGreaterThan(0);
        for (const heading of headings) {
            expect(heading).toHaveClass('font-display');
        }
    });
});
