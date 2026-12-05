import { format } from 'date-fns-v2';
export const legacyStamp = () => format(new Date(), 'HH:mm');
