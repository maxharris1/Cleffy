import { formNoteClassName, formNoteLinkClassName, linkClassName } from '@/ui/classNames';

type AgreementTone = 'small-print' | 'form-note';

type AgreementNoteProps = {
    tone?: AgreementTone;
    className?: string;
} & (
    | {
          variant?: 'agree';
          /** What the person is about to do, completing "By … you agree": "creating an account". */
          action: string;
      }
    | {
          variant: 'attest16';
      }
);

const TONE_CLASSES: Record<AgreementTone, { note: string; link: string }> = {
    'small-print': { note: 'text-xs text-stone-500', link: `${linkClassName} text-xs` },
    'form-note': { note: formNoteClassName, link: formNoteLinkClassName },
};

/**
 * "By creating an account you agree to the Terms of Service and Privacy Policy."
 *
 * Shown next to every control that creates an account or a paid relationship.
 * The links open in a new tab: they sit beside a half-filled form or an open
 * pricing dialog, and following one must not throw that away. Plain anchors
 * rather than router Links for the same reason — a new tab is a full page load
 * either way, and this way the note needs no router above it (the pricing
 * dialog is mounted from places that have none in tests).
 */
export const AgreementNote = ({ tone = 'small-print', className = '', ...rest }: AgreementNoteProps) => {
    const { note, link } = TONE_CLASSES[tone];
    // No wrap on touch: a link split across two lines can't carry the enlarged hit area.
    const linkClass = `${link} pointer-coarse:whitespace-nowrap`;
    return (
        // Looser lines on touch so the two links' enlarged hit areas don't cover each other when they stack.
        <p className={`${note} leading-relaxed pointer-coarse:leading-8 ${className}`}>
            {rest.variant === 'attest16'
                ? "By continuing you confirm you're 16 or older and agree to the"
                : `By ${rest.action} you agree to the`}{' '}
            <a href="/terms" target="_blank" rel="noopener noreferrer" className={linkClass}>
                Terms of Service
            </a>{' '}
            and{' '}
            <a href="/privacy" target="_blank" rel="noopener noreferrer" className={linkClass}>
                Privacy Policy
            </a>
            .
        </p>
    );
};
