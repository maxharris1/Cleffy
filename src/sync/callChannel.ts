export const callTopic = (scoreId: string, epoch: number, studentId: string): string => {
    if (!Number.isInteger(epoch) || epoch < 0 || epoch > 999_999_999) {
        throw new RangeError('Call topic generation must be an integer from 0 to 999999999');
    }
    return `call:${scoreId}:${epoch}:${studentId}`;
};
