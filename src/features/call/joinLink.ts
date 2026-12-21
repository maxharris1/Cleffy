export const CALL_JOIN_PATH = '/assignments?call=join';

export const isCallJoinSearch = (search: string): boolean => new URLSearchParams(search).get('call') === 'join';
