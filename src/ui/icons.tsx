import {
    ArrowLeft,
    Check,
    ChevronDown,
    ChevronLeft,
    ChevronRight,
    ChevronUp,
    Columns2,
    Copy,
    EllipsisVertical,
    FileText,
    Hourglass,
    LayoutGrid,
    Link,
    Library,
    List,
    LocateFixed,
    Mail,
    Maximize,
    MessageSquare,
    Mic,
    MicOff,
    Minus,
    MoveVertical,
    Music,
    Pause,
    PhoneOff,
    Play,
    Plus,
    Pointer,
    RectangleVertical,
    Redo2,
    RefreshCw,
    Repeat,
    Search,
    Settings2,
    Share,
    SkipBack,
    Square,
    SquareCheck,
    Star,
    Tags,
    Timer,
    Undo2,
    Upload,
    Users,
    Video,
    VideoOff,
    Volume2,
    VolumeX,
    WandSparkles,
    X,
} from 'lucide-react';
import type { LucideIcon, LucideProps } from 'lucide-react';

/**
 * Lucide icons pinned to the 1.75 stroke of the hand-drawn tool icons in the
 * viewer toolbar, and aria-hidden by default (pair with aria-label on the control).
 */
const withBrandStroke = (Icon: LucideIcon) => {
    const BrandIcon = (props: LucideProps) => <Icon strokeWidth={1.75} aria-hidden="true" {...props} />;
    BrandIcon.displayName = `Brand(${Icon.displayName ?? 'Icon'})`;
    return BrandIcon;
};

export const ArrowLeftIcon = withBrandStroke(ArrowLeft);
export const CloseIcon = withBrandStroke(X);
export const CheckIcon = withBrandStroke(Check);
export const LinkIcon = withBrandStroke(Link);
export const UndoIcon = withBrandStroke(Undo2);
export const RedoIcon = withBrandStroke(Redo2);
export const ZoomInIcon = withBrandStroke(Plus);
export const PlusIcon = withBrandStroke(Plus);
export const ZoomOutIcon = withBrandStroke(Minus);
export const SinglePageIcon = withBrandStroke(RectangleVertical);
export const TwoPagesIcon = withBrandStroke(Columns2);
export const CheckboxIcon = withBrandStroke(Square);
export const CheckboxCheckedIcon = withBrandStroke(SquareCheck);
export const PointerIcon = withBrandStroke(Pointer);
export const ScrollIcon = withBrandStroke(MoveVertical);
export const MailIcon = withBrandStroke(Mail);
export const MessageIcon = withBrandStroke(MessageSquare);
export const CopyIcon = withBrandStroke(Copy);
export const PrintHandwritingIcon = withBrandStroke(WandSparkles);
export const StarIcon = withBrandStroke(Star);
export const TagIcon = withBrandStroke(Tags);
export const MoreVerticalIcon = withBrandStroke(EllipsisVertical);
export const SettingsIcon = withBrandStroke(Settings2);
export const UploadIcon = withBrandStroke(Upload);
export const ShareIcon = withBrandStroke(Share);
export const LayoutGridIcon = withBrandStroke(LayoutGrid);
export const ListIcon = withBrandStroke(List);
export const LibraryIcon = withBrandStroke(Library);
export const StudentsIcon = withBrandStroke(Users);
export const VideoIcon = withBrandStroke(Video);
export const VideoOffIcon = withBrandStroke(VideoOff);
export const MicIcon = withBrandStroke(Mic);
export const MicOffIcon = withBrandStroke(MicOff);
export const PhoneOffIcon = withBrandStroke(PhoneOff);
export const SearchIcon = withBrandStroke(Search);

// Play-along transport.
export const PlayIcon = withBrandStroke(Play);
export const PauseIcon = withBrandStroke(Pause);
export const StopIcon = withBrandStroke(Square);
export const SkipBackIcon = withBrandStroke(SkipBack);
export const HourglassIcon = withBrandStroke(Hourglass);
export const ChevronLeftIcon = withBrandStroke(ChevronLeft);
export const ChevronRightIcon = withBrandStroke(ChevronRight);
export const ChevronDownIcon = withBrandStroke(ChevronDown);
export const FileTextIcon = withBrandStroke(FileText);
export const ChevronUpIcon = withBrandStroke(ChevronUp);
export const Volume2Icon = withBrandStroke(Volume2);
export const VolumeXIcon = withBrandStroke(VolumeX);
export const RepeatIcon = withBrandStroke(Repeat);
export const MetronomeIcon = withBrandStroke(Timer);
export const FollowIcon = withBrandStroke(LocateFixed);
export const MusicIcon = withBrandStroke(Music);
export const FullScreenIcon = withBrandStroke(Maximize);
export const RetryIcon = withBrandStroke(RefreshCw);
