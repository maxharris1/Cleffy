import { describe, expect, it } from 'vitest';
import { scorePdfPathAllowed } from '../../supabase/functions/_shared/imslpPdfCache';

const doc = '3f1c2a10-0c0b-4000-8000-000000000001';
const legacy = '3f1c2a10-0c0b-4000-8000-000000000002';
const imslp = `00000000-0000-0000-0000-000000000000/${'a'.repeat(64)}.pdf`;
const readable = (paths: string[]) => async (path: string) => paths.includes(path);

describe('scorePdfPathAllowed', () => {
    it('accepts a score on its own PDF and on the shared IMSLP cache', async () => {
        expect(await scorePdfPathAllowed(doc, `${doc}/original.pdf`, readable([]))).toBe(true);
        expect(await scorePdfPathAllowed(doc, imslp, readable([]))).toBe(true);
    });

    it("accepts a backfilled original reading the assigned score's PDF it may read", async () => {
        expect(await scorePdfPathAllowed(doc, `${legacy}/original.pdf`, readable([`${legacy}/original.pdf`]))).toBe(
            true,
        );
    });

    it('refuses another folder the caller cannot read through a copy', async () => {
        expect(await scorePdfPathAllowed(doc, `${legacy}/original.pdf`, readable([]))).toBe(false);
    });

    it('refuses a malformed path even when the check would pass', async () => {
        expect(await scorePdfPathAllowed(doc, `${legacy}/../x/original.pdf`, async () => true)).toBe(false);
        expect(await scorePdfPathAllowed(doc, `${legacy}/cover.png`, async () => true)).toBe(false);
    });
});
