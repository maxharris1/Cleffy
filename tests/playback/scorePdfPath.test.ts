import { describe, expect, it } from 'vitest';
import { scorePdfSource } from '../../supabase/functions/_shared/imslpPdfCache';

const doc = '3f1c2a10-0c0b-4000-8000-000000000001';
const legacy = '3f1c2a10-0c0b-4000-8000-000000000002';
const imslp = `00000000-0000-0000-0000-000000000000/${'a'.repeat(64)}.pdf`;
const readable = (paths: string[]) => async (path: string) => paths.includes(path);

describe('scorePdfSource', () => {
    it('accepts a score on its own PDF and on the shared IMSLP cache', async () => {
        expect(await scorePdfSource(doc, `${doc}/original.pdf`, readable([]))).toBe('own');
        expect(await scorePdfSource(doc, imslp, readable([]))).toBe('imslp');
    });

    it("accepts a backfilled original reading the assigned score's PDF it may read", async () => {
        expect(await scorePdfSource(doc, `${legacy}/original.pdf`, readable([`${legacy}/original.pdf`]))).toBe(
            'read-through-copy',
        );
    });

    it('refuses another folder the caller cannot read through a copy', async () => {
        expect(await scorePdfSource(doc, `${legacy}/original.pdf`, readable([]))).toBeNull();
    });

    it('refuses a malformed path even when the check would pass', async () => {
        expect(await scorePdfSource(doc, `${legacy}/../x/original.pdf`, async () => true)).toBeNull();
        expect(await scorePdfSource(doc, `${legacy}/cover.png`, async () => true)).toBeNull();
    });
});
