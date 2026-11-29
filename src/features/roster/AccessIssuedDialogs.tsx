import { StudentCodeCard } from '@/features/roster/StudentCodeCard';
import type { CodeCard } from '@/features/roster/studentActions';
import { Button } from '@/ui/Button';
import { Dialog } from '@/ui/Dialog';
import { PrinterIcon } from '@/ui/icons';

export const SetupCardDialog = ({
    card,
    teacherName,
    onClose,
}: {
    card: CodeCard;
    teacherName: string | undefined;
    onClose: () => void;
}) => (
    <Dialog label="Setup card" onClose={onClose} maxWidth={480}>
        <p className="text-[15px] leading-normal text-ink-muted">
            Print this now or write it down. The code is stored as a hash, so nothing can read it back — a lost card is
            replaced by resetting their access, never recovered. It works once: the student spends it choosing their
            username and password.
        </p>
        <StudentCodeCard
            displayName={card.displayName}
            loginCode={card.loginCode}
            username={card.username}
            teacherName={teacherName}
            className="mt-5"
        />
        <div className="mt-[22px] flex justify-end gap-2">
            <Button variant="ghost" onClick={onClose}>
                Done
            </Button>
            <Button onClick={() => window.print()}>
                <PrinterIcon size={17} />
                Print card
            </Button>
        </div>
    </Dialog>
);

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
