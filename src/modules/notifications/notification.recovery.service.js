import crypto from 'node:crypto';
import ClientRegistrationRequest from '../client-registration-requests/client-registration-request.model.js';
import { CLIENT_REGISTRATION_REQUEST_STATUS } from '../client-registration-requests/client-registration-request.constants.js';
import NotificationOutbox from './notification-outbox.model.js';
import NotificationRecoveryCursor from './notification-recovery-cursor.model.js';
import {
    enqueueRegistrationSubmitted,
    registrationIdempotencyKey,
} from './notification.outbox.service.js';
import { persistTrainerInboxNotification } from './notification.persist.service.js';
import {
    NOTIFICATION_TYPES,
    REGISTRATION_RECOVERY_CURSOR_KEY,
} from './notification.constants.js';
import {
    acquireCursorLease,
    holdsCursorLease,
    releaseCursorLease,
    saveOwnedCursor,
} from './notification.cursor-lease.js';

export { REGISTRATION_RECOVERY_CURSOR_KEY };
export const REGISTRATION_RECOVERY_BATCH_SIZE = 50;

export const saveRegistrationRecoveryCursor = (lastRequestId, owner, now = new Date()) =>
    saveOwnedCursor(
        NotificationRecoveryCursor,
        REGISTRATION_RECOVERY_CURSOR_KEY,
        owner,
        { lastRequestId },
        now
    );

export const recoverMissingRegistrationNotifications = async ({
    batchSize = REGISTRATION_RECOVERY_BATCH_SIZE,
    deadlineAt = null,
    maxBatches = null,
    owner = crypto.randomUUID(),
    now = new Date(),
    enqueueFn = enqueueRegistrationSubmitted,
} = {}) => {
    const summary = {
        scanned: 0,
        recovered: 0,
        existing: 0,
        skipped: 0,
        batches: 0,
        stoppedForBudget: false,
        completedPass: false,
        acquired: false,
        lostOwnership: false,
        enqueueFailed: false,
    };

    const leaseNow = new Date();
    const leased = await acquireCursorLease(
        NotificationRecoveryCursor,
        REGISTRATION_RECOVERY_CURSOR_KEY,
        owner,
        leaseNow
    );
    if (!leased) return summary;

    summary.acquired = true;
    let lastRequestId = leased.lastRequestId || null;

    try {
        for (;;) {
            if (deadlineAt && Date.now() >= deadlineAt) {
                summary.stoppedForBudget = true;
                break;
            }
            if (maxBatches !== null && summary.batches >= maxBatches) {
                break;
            }

            const query = {
                approvalStatus: CLIENT_REGISTRATION_REQUEST_STATUS.PENDING,
                trainerId: { $ne: null },
            };
            if (lastRequestId) query._id = { $gt: lastRequestId };

            const requests = await ClientRegistrationRequest.find(query)
                .select('_id trainerId approvalStatus')
                .sort({ _id: 1 })
                .limit(batchSize)
                .lean();

            summary.batches += 1;

            if (requests.length === 0) {
                const reset = await saveRegistrationRecoveryCursor(null, owner);
                if (!reset) {
                    summary.lostOwnership = true;
                    break;
                }
                summary.completedPass = true;
                break;
            }

            const keys = requests.map((request) => registrationIdempotencyKey(request._id));
            const existingRows = await NotificationOutbox.find({
                $or: [
                    { idempotencyKey: { $in: keys } },
                    {
                        type: NOTIFICATION_TYPES.REGISTRATION_SUBMITTED,
                        registrationRequestId: { $in: requests.map((request) => request._id) },
                    },
                ],
            })
                .select('idempotencyKey registrationRequestId')
                .lean();
            const existingKeys = new Set(existingRows.map((row) => row.idempotencyKey));
            const existingRequestIds = new Set(
                existingRows
                    .filter((row) => row.registrationRequestId)
                    .map((row) => String(row.registrationRequestId))
            );

            for (const request of requests) {
                if (deadlineAt && Date.now() >= deadlineAt) {
                    summary.stoppedForBudget = true;
                    return summary;
                }

                summary.scanned += 1;
                const key = registrationIdempotencyKey(request._id);
                if (existingKeys.has(key) || existingRequestIds.has(String(request._id))) {
                    summary.existing += 1;
                    await persistTrainerInboxNotification({
                        type: NOTIFICATION_TYPES.REGISTRATION_SUBMITTED,
                        recipientUserId: request.trainerId,
                        registrationRequestId: request._id,
                        dedupeKey: key,
                    });
                } else {
                    const ownsLease = await holdsCursorLease(
                        NotificationRecoveryCursor,
                        REGISTRATION_RECOVERY_CURSOR_KEY,
                        owner
                    );
                    if (!ownsLease) {
                        summary.lostOwnership = true;
                        return summary;
                    }

                    try {
                        const created = await enqueueFn(request);
                        if (created) summary.recovered += 1;
                        else summary.existing += 1;
                    } catch (error) {
                        summary.skipped += 1;
                        summary.enqueueFailed = true;
                        console.warn('[notifications] Registration recovery enqueue failed', {
                            code: error?.code === 11000 ? 'duplicate' : 'enqueue_failed',
                        });
                        return summary;
                    }
                }

                lastRequestId = request._id;
                const saved = await saveRegistrationRecoveryCursor(lastRequestId, owner);
                if (!saved) {
                    summary.lostOwnership = true;
                    return summary;
                }
            }

            if (requests.length < batchSize) {
                const reset = await saveRegistrationRecoveryCursor(null, owner);
                if (!reset) {
                    summary.lostOwnership = true;
                    break;
                }
                summary.completedPass = true;
                break;
            }
        }

        return summary;
    } finally {
        await releaseCursorLease(
            NotificationRecoveryCursor,
            REGISTRATION_RECOVERY_CURSOR_KEY,
            owner
        );
    }
};
