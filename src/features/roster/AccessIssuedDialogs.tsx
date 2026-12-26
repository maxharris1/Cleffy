import { useLayoutEffect, useRef, useState } from 'react';

import { setupCardMessage } from '@/features/roster/setupCardMessage';
import { StudentCodeCard } from '@/features/roster/StudentCodeCard';
import type { CodeCard } from '@/features/roster/studentActions';
import { useFlash } from '@/lib/useFlash';
import { Button } from '@/ui/Button';
import { buttonClassName } from '@/ui/classNames';
import { Dialog } from '@/ui/Dialog';
import { ErrorText } from '@/ui/ErrorText';
import { CopyIcon, MailIcon, MessageIcon, ShareIcon } from '@/ui/icons';

export const SetupCardDialog = ({
    card,
    teacherName,
    onClose,
}: {
    card: CodeCard;
    teacherName: string | undefined;
    onClose: () => void;
}) => {
    const { subject, body } = setupCardMessage({ card, teacherName, origin: window.location.origin });
    const canShare = typeof navigator.share === 'function';
    const [copied, flashCopied, clearCopied] = useFlash<CodeCard>(2000);
    const [shareFailedFor, setShareFailedFor] = useState<CodeCard | null>(null);
    const [failure, setFailure] = useState<{ card: CodeCard; message: string } | null>(null);
    const offerCopy = !canShare || shareFailedFor === card;
    const actions = useRef<HTMLDivElement>(null);

    useLayoutEffect(() => {
        if (failure?.card === card) {
            actions.current?.scrollIntoView?.({ block: 'nearest' });
        }
    }, [card, failure]);

    const share = async () => {
        try {
            await navigator.share({ title: subject, text: body });
            setFailure(null);
        } catch (error) {
            if (error instanceof DOMException && error.name === 'AbortError') {
                return;
            }
            setShareFailedFor(card);
            setFailure({ card, message: 'Could not share from this device. Copy the message, or use Email or Text.' });
        }
    };

    const copy = async () => {
        try {
            await navigator.clipboard.writeText(body);
            setFailure(null);
            flashCopied(card);
        } catch {
            clearCopied();
            setFailure({ card, message: 'Could not copy. Write the code down instead.' });
        }
    };

    return (
        <Dialog label="Setup card" onClose={onClose} maxWidth={480}>
            <p className="text-[15px] leading-normal text-ink-muted">
                Send this to your student now, or write it down. The code is stored as a hash, so nothing can read it
                back — a lost card is replaced by resetting their access, never recovered. It works once: the student
                spends it choosing their username and password.
            </p>
            <StudentCodeCard
                displayName={card.displayName}
                loginCode={card.loginCode}
                username={card.username}
                teacherName={teacherName}
                className="mt-5"
            />
            <div ref={actions} className="mt-[22px] flex scroll-mb-7 flex-wrap justify-end gap-2">
                <Button variant="ghost" onClick={onClose}>
                    Done
                </Button>
                <a
                    href={`mailto:?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`}
                    className={buttonClassName('secondary')}
                >
                    <MailIcon size={17} />
                    Email
                </a>
                <a href={`sms:?&body=${encodeURIComponent(body)}`} className={buttonClassName('secondary')}>
                    <MessageIcon size={17} />
                    Text
                </a>
                {offerCopy ? (
                    <Button variant={canShare ? 'secondary' : 'primary'} onClick={() => void copy()}>
                        <CopyIcon size={17} />
                        {copied === card ? 'Copied' : 'Copy'}
                    </Button>
                ) : null}
                {canShare ? (
                    <Button onClick={() => void share()}>
                        <ShareIcon size={17} />
                        Share
                    </Button>
                ) : null}
                {failure?.card === card ? <ErrorText className="mt-1 w-full">{failure.message}</ErrorText> : null}
            </div>
        </Dialog>
    );
};

export const InviteSentDialog = ({ email, onClose }: { email: string; onClose: () => void }) => (
    <Dialog label="Invite sent" onClose={onClose}>
        <p className="text-sm leading-relaxed text-stone-600">Invite sent to</p>
        {/* Large on purpose. This is the teacher's second look at an
            address they typed once, and a typo here does not bounce
            back to them — it silently mails a stranger a link into a
            child's account, so the address gets read, not skimmed. */}
        <p className="mt-1 break-words font-display text-xl font-semibold text-stone-800">{email}</p>
        <p className="mt-3 text-sm leading-relaxed text-stone-500">
            The link lets them choose a password. Wrong address? Archive this student and add them again.
        </p>
        <div className="mt-5 flex justify-end">
            <Button size="sm" onClick={onClose}>
                Done
            </Button>
        </div>
    </Dialog>
);
