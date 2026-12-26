import { PhoneOffIcon } from '@/ui/icons';
import { Menu, MenuItem } from '@/ui/Menu';

interface CallMenuProps {
    phone: boolean;
    onLeave: () => void;
    onEnd?: () => void;
}

export const CallMenu = ({ phone, onLeave, onEnd }: CallMenuProps) => {
    const className = `inline-flex h-9 items-center justify-center gap-1.5 rounded-full bg-red-700 text-[13px] font-semibold text-white hover:bg-red-800 ${phone ? 'w-9' : 'px-3'}`;
    const content = (
        <>
            <PhoneOffIcon size={16} />
            <span className={phone ? 'sr-only' : undefined}>Leave</span>
        </>
    );
    return onEnd ? (
        <Menu label="Leave" side="top" triggerClassName={className} triggerContent={content}>
            <MenuItem onClick={onLeave}>Leave call</MenuItem>
            <MenuItem danger onClick={onEnd}>
                End call for both
            </MenuItem>
        </Menu>
    ) : (
        <button type="button" onClick={onLeave} className={className}>
            {content}
        </button>
    );
};
