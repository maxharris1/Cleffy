export interface NeededJob {
    result: string;
    outputs?: Record<string, string>;
}
export function checksProblems(needs: Record<string, NeededJob>, options: { forkPr: boolean }): string[];
