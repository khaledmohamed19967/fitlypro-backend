export const NOTIFICATION_TYPES = Object.freeze({
    REGISTRATION_SUBMITTED: 'registration_submitted',
    SUBSCRIPTION_EXPIRING_SOON: 'subscription_expiring_soon',
    SUBSCRIPTION_EXPIRES_TODAY: 'subscription_expires_today',
    SUBSCRIPTION_EXPIRED: 'subscription_expired',
});

export const RECIPIENT_ROLES = Object.freeze({
    TRAINER: 'trainer',
    CLIENT: 'client',
});

export const NOTIFICATION_ENTITY_TYPES = Object.freeze({
    REGISTRATION_REQUEST: 'registration_request',
    CLIENT: 'client',
});

export const NOTIFICATION_INBOX_ACTION_URL = '/trainer/clients';
export const NOTIFICATION_LIST_DEFAULT_PAGE = 1;
export const NOTIFICATION_LIST_DEFAULT_LIMIT = 20;
export const NOTIFICATION_LIST_MAX_LIMIT = 50;

export const OUTBOX_STATUSES = Object.freeze({
    PENDING: 'pending',
    PROCESSING: 'processing',
    SENT: 'sent',
    FAILED: 'failed',
    SKIPPED: 'skipped',
});

export const OUTBOX_MAX_ATTEMPTS = 8;
export const OUTBOX_STALE_PROCESSING_MS = 5 * 60 * 1000;
export const OUTBOX_BASE_RETRY_MS = 30 * 1000;
export const OUTBOX_MAX_RETRY_MS = 60 * 60 * 1000;
export const TARGET_SCHEDULER_INTERVAL_MS = 60 * 1000;
export const EXPIRES_TODAY_DELIVERY_GRACE_MS = 6 * 60 * 60 * 1000;
export const EXHAUSTED_RETRY_AT = '9999-01-01T00:00:00.000Z';
export const SCHEDULER_LOCK_KEY = 'subscription-notifications';
export const SCHEDULER_LOCK_MS = 10 * 60 * 1000;
export const CLIENT_SCAN_BATCH_SIZE = 100;
export const OUTBOX_PROCESS_BATCH_SIZE = 25;
export const OUTBOX_DRAIN_TIME_BUDGET_MS = 20 * 1000;
export const WORKER_TIME_BUDGET_MS = 20 * 1000;
export const SAFE_WORKER_BUDGET_MS = 20 * 1000;
export const EXTERNAL_SCHEDULER_TIMEOUT_MS = 30 * 1000;
export const PLATFORM_MAX_DURATION_MS = 60 * 1000;
export const PLATFORM_SAFETY_MARGIN_MS = 20 * 1000;
export const CURSOR_LEASE_MS = 90 * 1000;
export const RECOVERY_BUDGET_RATIO = 0.25;
export const SCAN_BUDGET_RATIO = 0.3;
export const DRAIN_BUDGET_RATIO = 0.45;
export const CLIENT_DELIVERY_HOLD_MS = 24 * 60 * 60 * 1000;
export const REGISTRATION_RECOVERY_CURSOR_KEY = 'registration-submitted-recovery';
export const SUBSCRIPTION_SCAN_CURSOR_KEY = 'subscription-scan';
export const SUBSCRIPTION_SCHEDULE_REPAIR_CURSOR_KEY = 'subscription-schedule-repair';
export const SUBSCRIPTION_SCHEDULE_JOB_REPAIR_CURSOR_KEY = 'subscription-schedule-job-repair';
export const SCHEDULED_JOB_STATUSES = Object.freeze({
    PENDING: 'pending',
    PROCESSING: 'processing',
    COMPLETED: 'completed',
    CANCELLED: 'cancelled',
    FAILED: 'failed',
});
export const EXECUTABLE_SCHEDULED_JOB_STATUSES = Object.freeze([
    SCHEDULED_JOB_STATUSES.PENDING,
    SCHEDULED_JOB_STATUSES.FAILED,
    SCHEDULED_JOB_STATUSES.PROCESSING,
]);
export const SCHEDULED_JOB_BATCH_SIZE = 25;
export const SCHEDULED_JOB_STALE_MS = 5 * 60 * 1000;
export const SCHEDULED_JOB_MAX_ATTEMPTS = 8;
export const SCHEDULE_REPAIR_BATCH_SIZE = 25;
export const SCHEDULE_REPAIR_MAX_RECONCILE_ATTEMPTS = 3;
export const CLIENT_SUBSCRIPTION_STATUS_ID_INDEX = 'client_subscription_status_id';
export const SCHEDULED_JOB_STATUS_ID_INDEX = 'notification_scheduled_subscription_status_id';
export const RECOVERY_CURSOR_LEASE_INDEX = 'notification_recovery_cursor_lease';

export const INVALID_TOKEN_CODES = Object.freeze([
    'messaging/invalid-registration-token',
    'messaging/registration-token-not-registered',
]);

export const TRANSIENT_FIREBASE_CODES = Object.freeze([
    'messaging/internal-error',
    'messaging/server-unavailable',
    'messaging/unavailable',
    'messaging/timeout',
    'messaging/unknown-error',
]);
