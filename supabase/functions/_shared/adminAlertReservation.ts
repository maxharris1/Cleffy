/** Outcomes `reserve_admin_activity_alert` returns. `unavailable` is the client's word for an RPC that did not answer. */
export const ADMIN_ALERT_RESERVATIONS = [
    'reserved',
    'already_reserved',
    'hour_full',
    'day_full',
    'hour_pending',
    'day_pending',
    'lease_lost',
] as const;

export type AdminAlertReservationResult = (typeof ADMIN_ALERT_RESERVATIONS)[number];

export type AdminAlertReservation = AdminAlertReservationResult | 'unavailable';

export const isAdminAlertReservationResult = (data: unknown): data is AdminAlertReservationResult =>
    (ADMIN_ALERT_RESERVATIONS as readonly unknown[]).includes(data);
