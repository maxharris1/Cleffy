import type { Locator, Page } from 'playwright';

interface VideoSample {
    paused: boolean;
    readyState: number;
    videoWidth: number;
    currentTime: number;
}

interface SideConnection {
    connected: boolean;
    advancing: boolean;
    samples: [VideoSample | null, VideoSample | null];
}

export interface StudentCallEndResult {
    status: 'PASS' | 'FAIL' | 'BLOCKED';
    problems: string[];
    connection: { teacher: SideConnection; student: SideConnection };
    ended?: { message: string | null; videoCount: number; buttons: string[]; links: string[] };
    end?: { teacherWindowGone: boolean; studentEndedNotice: boolean; studentWindowGoneAfterClose: boolean };
    pageUsable?: boolean;
}

export declare const checkStudentCallEnd: (options: {
    teacher: Page;
    student: Page;
    teacherName?: string;
    pageControl: Locator;
    pageResult: Locator;
    evidenceDir: string;
    timeout?: number;
}) => Promise<StudentCallEndResult>;
