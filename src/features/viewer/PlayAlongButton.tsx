import { buttonClassName } from '@/ui/classNames';
import { MusicIcon } from '@/ui/icons';
import { INK_TEXT_ACTION } from '@/ui/onInk';

interface PlayAlongButtonProps {
    open: boolean;
    analyzing: boolean;
    onToggle: () => void;
}

export const PlayAlongButton = ({ open, analyzing, onToggle }: PlayAlongButtonProps) => (
    <button
        type="button"
        title={open ? 'Hide the play-along panel' : 'Play-along — listen to the score, or generate it'}
        aria-label="Play-along"
        aria-expanded={open}
        aria-controls="play-along-bar"
        onClick={onToggle}
        className={buttonClassName(
            'inkGhost',
            'sm',
            `relative lg:max-xl:min-w-11 aria-expanded:bg-paper/10 aria-expanded:text-paper ${INK_TEXT_ACTION}`,
        )}
    >
        <MusicIcon size={16} />
        <span className="hidden sm:inline lg:max-xl:hidden">Play-along</span>
        {analyzing ? (
            <span
                aria-hidden="true"
                title="Analyzing score…"
                className="absolute -right-0.5 -top-0.5 h-2 w-2 animate-pulse rounded-full bg-accent"
            />
        ) : null}
    </button>
);
