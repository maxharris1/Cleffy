import { Link } from 'react-router';

import {
    ORIGINAL_DETAIL,
    ORIGINAL_LABEL,
    OWN_COPY,
    copyLabel,
    groupCopyNames,
    type GroupCopyName,
    type ScoreCopy,
} from '@/features/roster/copyIndex';
import { initialsOf } from '@/features/account/initials';
import { peerColor } from '@/lib/colors';
import { CheckIcon, ChevronDownIcon, FileTextIcon } from '@/ui/icons';
import { Menu, MenuItem, type MenuProps } from '@/ui/Menu';

type CopyTrigger = Pick<MenuProps, 'label' | 'triggerClassName' | 'triggerContent'>;

type CopySwitcherMenuProps = {
    /** The score's title; the menu heads with the work's part of it. */
    title: string;
    /** Null when the original was deleted: there is no Original row then. */
    originalId: string | null;
    /** Student copies first, then group copies (see copiesOfScore). */
    copies: ScoreCopy[];
} & ({ current: string; trigger?: never } | { current?: never; trigger: CopyTrigger });

const TITLE_SEPARATOR = ' — ';

const workOf = (title: string): string => {
    const at = title.indexOf(TITLE_SEPARATOR);
    const work = at < 0 ? '' : title.slice(at + TITLE_SEPARATOR.length).trim();
    return work || title;
};

const firstMember = (copy: ScoreCopy) => copy.members[0];

const PillAvatar = ({ copy }: { copy: ScoreCopy }) => {
    const member = firstMember(copy);
    const single = copy.kind === 'student' && member;
    return (
        <span
            aria-hidden="true"
            style={single ? { backgroundColor: peerColor(member.studentUserId) } : undefined}
            className={`inline-flex size-6 shrink-0 items-center justify-center rounded-full text-[10px] font-semibold text-white shadow-[0_0_0_2px_#1c1917] max-sm:size-5 max-sm:text-[9px] max-sm:shadow-[0_0_0_1px_#1c1917] ${
                single ? '' : 'bg-[#57534e]'
            }`}
        >
            {single ? Array.from(initialsOf(member.name))[0] : copy.members.length}
        </span>
    );
};

const RowAvatar = ({ copy }: { copy: ScoreCopy | null }) => {
    if (!copy) {
        return (
            <span
                aria-hidden="true"
                className="inline-flex size-[30px] shrink-0 items-center justify-center rounded-full border-[1.5px] border-[#cfc9bb] text-stone-700"
            >
                <FileTextIcon size={15} />
            </span>
        );
    }
    const member = firstMember(copy);
    const single = copy.kind === 'student' && member;
    return (
        <span
            aria-hidden="true"
            style={single ? { backgroundColor: peerColor(member.studentUserId) } : undefined}
            className={`inline-flex size-[30px] shrink-0 items-center justify-center rounded-full text-[11px] font-semibold text-white shadow-[0_0_0_2px_#fff] ${
                single ? '' : 'bg-[#57534e]'
            }`}
        >
            {single ? initialsOf(member.name) : copy.members.length}
        </span>
    );
};

type GroupNames = Map<string, GroupCopyName>;

const rowNames = (copy: ScoreCopy, groupNames: GroupNames): GroupCopyName => {
    const member = firstMember(copy);
    if (copy.kind === 'group') {
        return groupNames.get(copy.id)!;
    }
    return { label: member ? member.name : copyLabel(copy), detail: OWN_COPY };
};

const Row = ({
    id,
    copy,
    names,
    current,
}: {
    id: string;
    copy: ScoreCopy | null;
    names: GroupCopyName;
    current: boolean;
}) => (
    <MenuItem
        render={<Link to={`/doc/${id}`} aria-current={current ? 'true' : undefined} />}
        className={`flex min-h-14 w-full cursor-pointer select-none items-center gap-3 rounded-xl px-3 py-1.5 text-left text-stone-800 outline-none data-highlighted:bg-ink/5 ${
            current ? 'bg-[#e9e8fb] data-highlighted:bg-[#e9e8fb]' : ''
        }`}
    >
        <RowAvatar copy={copy} />
        <span className="flex min-w-0 flex-1 flex-col">
            <span className="truncate text-[15px] font-semibold">{names.label}</span>
            <span className="truncate text-[13px] text-[#57534e]">{names.detail}</span>
        </span>
        {current ? <CheckIcon size={18} className="shrink-0 text-[#4338ca]" /> : null}
    </MenuItem>
);

const viewerTrigger = (open: ScoreCopy | null, groupNames: GroupNames): CopyTrigger => {
    const label = !open ? ORIGINAL_LABEL : open.kind === 'group' ? groupNames.get(open.id)!.label : copyLabel(open);
    return {
        label: `Whose copy: ${label}. Switch copy`,
        triggerClassName: `ml-1 inline-flex min-h-11 flex-none items-center justify-center gap-0.5 rounded-full border-[1.5px] border-paper/34 bg-paper/8 text-sm font-semibold text-paper hover:bg-paper/14 max-sm:w-11 sm:ml-3 sm:flex-initial sm:gap-2 sm:pr-3 ${
            open ? 'sm:min-w-20 sm:pl-2' : 'sm:min-w-13 sm:pl-3'
        }`,
        triggerContent: (
            <>
                {open ? <PillAvatar copy={open} /> : <FileTextIcon size={20} className="sm:hidden" />}
                <span className="hidden min-w-0 max-w-60 truncate sm:block">{label}</span>
                <ChevronDownIcon size={16} className="shrink-0 max-sm:size-3.5" />
            </>
        ),
    };
};

export const CopySwitcherMenu = ({ title, current, originalId, copies, trigger }: CopySwitcherMenuProps) => {
    const groupNames = groupCopyNames(copies);
    return (
        <Menu
            {...(trigger ?? viewerTrigger(copies.find(({ id }) => id === current) ?? null, groupNames))}
            menuLabel="Switch copy"
            popupClassName={
                trigger
                    ? 'w-[320px] max-w-[calc(100%-32px)]'
                    : 'w-[320px] max-w-[calc(100vw-32px)] sm:max-w-[calc(100%-32px)]'
            }
            align="start"
        >
            <p className="px-3 pb-1 pt-2 text-xs font-semibold uppercase tracking-[0.08em] text-[#57534e]">
                {`${workOf(title)} · whose copy`}
            </p>
            {originalId ? (
                <Row
                    id={originalId}
                    copy={null}
                    names={{ label: ORIGINAL_LABEL, detail: ORIGINAL_DETAIL }}
                    current={current === originalId}
                />
            ) : null}
            {copies.map((copy) => (
                <Row
                    key={copy.id}
                    id={copy.id}
                    copy={copy}
                    names={rowNames(copy, groupNames)}
                    current={copy.id === current}
                />
            ))}
        </Menu>
    );
};
