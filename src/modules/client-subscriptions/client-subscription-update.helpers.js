import {
    resolveSubscriptionDaysUntilEnd,
    utcCalendarDayMs,
} from '../clients/client.subscription-attention.js';

// Seven calendar dates, counting the start date: offsets 0 through 6.
export const SUBSCRIPTION_EDIT_WINDOW_DAYS = 7;

export const SUBSCRIPTION_UPDATE_ERROR_CODES = Object.freeze({
    NOT_FOUND: 'SUBSCRIPTION_NOT_FOUND',
    EDIT_WINDOW_EXPIRED: 'SUBSCRIPTION_EDIT_WINDOW_EXPIRED',
    INVALID_START_DATE: 'SUBSCRIPTION_START_DATE_INVALID',
    ALREADY_EXPIRED: 'SUBSCRIPTION_ALREADY_EXPIRED',
    END_DATE_IN_PAST: 'SUBSCRIPTION_END_DATE_IN_PAST',
    COMPLETED: 'SUBSCRIPTION_COMPLETED',
    CANCELLED: 'SUBSCRIPTION_CANCELLED',
    ONGOING_NOT_ELIGIBLE: 'ONGOING_SUBSCRIPTION_NOT_EDITABLE',
    CLIENT_NOT_OWNED: 'CLIENT_NOT_OWNED_BY_TRAINER',
    UPDATE_CONFLICT: 'SUBSCRIPTION_UPDATE_CONFLICT',
    TRANSACTION_UNAVAILABLE: 'SUBSCRIPTION_UPDATE_TRANSACTION_UNAVAILABLE',
    INVALID_DURATION: 'INVALID_PACKAGE_DURATION',
});

/** Capture the first state observed by an update request across transaction retries. */
export const captureSubscriptionUpdateState = (subscription) => ({
    id: String(subscription?._id ?? subscription?.id ?? ''),
    version: subscription?.__v ?? null,
    packageDuration: subscription?.packageDuration ?? null,
    startDateMs: subscription?.startDate == null
        ? null
        : new Date(subscription.startDate).getTime(),
    endDateMs: subscription?.endDate == null
        ? null
        : new Date(subscription.endDate).getTime(),
});

export const matchesSubscriptionUpdateState = (subscription, expected) => {
    const actual = captureSubscriptionUpdateState(subscription);
    return (
        actual.id === expected.id &&
        actual.version === expected.version &&
        actual.packageDuration === expected.packageDuration &&
        actual.startDateMs === expected.startDateMs &&
        actual.endDateMs === expected.endDateMs
    );
};

/**
 * Edit eligibility is an early correction window based on startDate's UTC
 * calendar day. Expiry validation remains delegated to the existing resolver.
 */
export const resolveSubscriptionUpdateEligibility = (
    subscription,
    now = new Date()
) => {
    if (!subscription) {
        return { eligible: false, code: SUBSCRIPTION_UPDATE_ERROR_CODES.NOT_FOUND };
    }

    if (subscription.status === 'completed') {
        return { eligible: false, code: SUBSCRIPTION_UPDATE_ERROR_CODES.COMPLETED };
    }
    if (subscription.status === 'cancelled') {
        return { eligible: false, code: SUBSCRIPTION_UPDATE_ERROR_CODES.CANCELLED };
    }
    if (subscription.status !== 'active') {
        return { eligible: false, code: SUBSCRIPTION_UPDATE_ERROR_CODES.NOT_FOUND };
    }
    if (subscription.packageDuration === 'ongoing') {
        return {
            eligible: false,
            code: SUBSCRIPTION_UPDATE_ERROR_CODES.ONGOING_NOT_ELIGIBLE,
        };
    }

    const startDay =
        subscription.startDate == null || subscription.startDate === ''
            ? null
            : utcCalendarDayMs(subscription.startDate);
    const today = utcCalendarDayMs(now);
    if (startDay == null || today == null) {
        return {
            eligible: false,
            code: SUBSCRIPTION_UPDATE_ERROR_CODES.INVALID_START_DATE,
        };
    }

    const resolved = resolveSubscriptionDaysUntilEnd(
        {
            startDate: subscription.startDate,
            packageDuration: subscription.packageDuration,
            endDate: subscription.endDate,
        },
        now
    );

    if (!resolved) {
        return { eligible: false, code: SUBSCRIPTION_UPDATE_ERROR_CODES.NOT_FOUND };
    }
    if (resolved.daysUntilEnd < 0) {
        return {
            eligible: false,
            code: SUBSCRIPTION_UPDATE_ERROR_CODES.ALREADY_EXPIRED,
            daysUntilEnd: resolved.daysUntilEnd,
        };
    }
    const daysSinceStart = Math.round((today - startDay) / 86_400_000);
    if (daysSinceStart < 0 || daysSinceStart >= SUBSCRIPTION_EDIT_WINDOW_DAYS) {
        return {
            eligible: false,
            code: SUBSCRIPTION_UPDATE_ERROR_CODES.EDIT_WINDOW_EXPIRED,
            daysSinceStart,
        };
    }

    return {
        eligible: true,
        daysSinceStart,
        effectiveEnd: resolved.effectiveEnd,
    };
};
