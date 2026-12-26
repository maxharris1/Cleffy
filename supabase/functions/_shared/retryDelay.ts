/** One minute, doubling per attempt, at most six hours: a sender down for a day still gets there. */
export const retryDelayMs = (attempts: number): number =>
    Math.min(60_000 * 2 ** Math.max(0, attempts - 1), 6 * 60 * 60_000);
