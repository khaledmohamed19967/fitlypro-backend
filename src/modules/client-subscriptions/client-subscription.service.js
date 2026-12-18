import mongoose from 'mongoose';
import ClientSubscription from './client-subscription.model.js';
import ClientSubscriptionAudit from './client-subscription-audit.model.js';
import { PACKAGE_DURATION_VALUES } from './client-subscription.constants.js';
import {
    buildSubscriptionEndDate,
    clearUserPackageSnapshotIfMatchesSubscription,
    isSubscriptionDateExpired,
    mapClientSubscriptionToPublic,
    syncUserPackageSnapshotFromSubscription,
    throwIfDuplicateActiveSubscription,
    utcCalendarDayMs,
    utcMidnightToday,
} from './client-subscription.helpers.js';
import {
    assertClientActiveForNewActivity,
    loadClientForCoachMutation,
} from '../clients/client.access.js';
import { ApiError } from '../../utils/ApiError.js';
import {
    captureSubscriptionUpdateState,
    matchesSubscriptionUpdateState,
    resolveSubscriptionUpdateEligibility,
    SUBSCRIPTION_UPDATE_ERROR_CODES,
} from './client-subscription-update.helpers.js';
import {
    cancelPendingSubscriptionJobs,
    syncSubscriptionSchedule,
} from '../notifications/notification.subscription-schedule.service.js';

const ACTIVE_CONFLICT = () =>
    new ApiError(409, 'Client already has an active subscription', [
        {
            field: 'clientId',
            message: 'Client already has an active subscription',
            code: 'ACTIVE_SUBSCRIPTION_EXISTS',
        },
    ]);

/**
 * @param {string|import('mongoose').Types.ObjectId} trainerId
 * @param {string|import('mongoose').Types.ObjectId} clientId
 */
const findActiveSubscription = (trainerId, clientId) =>
    ClientSubscription.findOne({
        trainerId,
        clientId,
        status: 'active',
    });

/**
 * Create a new active subscription for an owned client.
 *
 * @param {{ trainerId: string, clientId: string, packageDuration: string }} params
 * @returns {Promise<object>}
 */
const createSubscription = async ({ trainerId, clientId, packageDuration }) => {
    if (!PACKAGE_DURATION_VALUES.includes(packageDuration)) {
        throw new ApiError(400, 'Invalid package duration', [
            {
                field: 'packageDuration',
                message:
                    'Package duration must be 1_month, 3_months, 6_months, 12_months, or ongoing',
            },
        ]);
    }

    assertTransactionSupport();
    const startDate = utcMidnightToday();
    const endDate = buildSubscriptionEndDate({ packageDuration, startDate });
    let created;
    let createdId = null;
    let session;

    try {
        session = await mongoose.startSession();
        await session.withTransaction(async () => {
            created = null;
            if (createdId) {
                const replay = await ClientSubscription.findById(createdId).session(session);
                if (replay) {
                    created = replay;
                    return;
                }
            }

            const client = await loadClientForCoachMutation(clientId, trainerId, { session });
            assertClientActiveForNewActivity(client);

            const existingActive = await ClientSubscription.findOne({
                trainerId,
                clientId,
                status: 'active',
            }).session(session);

            if (existingActive) {
                if (isSubscriptionDateExpired(existingActive)) {
                    const completed = await ClientSubscription.findOneAndUpdate(
                        { _id: existingActive._id, status: 'active' },
                        { $set: { status: 'completed' }, $inc: { __v: 1 } },
                        { returnDocument: 'after', session }
                    );
                    if (!completed) {
                        throw ACTIVE_CONFLICT();
                    }
                    await cancelPendingSubscriptionJobs(
                        { subscriptionId: existingActive._id },
                        { session }
                    );
                } else {
                    throw ACTIVE_CONFLICT();
                }
            }

            try {
                const [row] = await ClientSubscription.create(
                    [
                        {
                            trainerId,
                            clientId,
                            packageDuration,
                            startDate,
                            endDate,
                            status: 'active',
                        },
                    ],
                    { session }
                );
                created = row;
            } catch (err) {
                throwIfDuplicateActiveSubscription(err);
                throw err;
            }

            await syncUserPackageSnapshotFromSubscription(clientId, created, { session });
            await syncSubscriptionSchedule(created, { session });

            createdId = created._id;
        });
    } catch (error) {
        const duplicateCode =
            error?.code === 11000 ||
            error?.code === 112 ||
            error?.codeName === 'DuplicateKey' ||
            error?.codeName === 'WriteConflict' ||
            error?.cause?.code === 11000;
        if (!(error instanceof ApiError) || error.statusCode === 500) {
            throwIfDuplicateActiveSubscription(error);
            if (duplicateCode) {
                throw ACTIVE_CONFLICT();
            }
            const raced = await findActiveSubscription(trainerId, clientId);
            if (raced) {
                throw ACTIVE_CONFLICT();
            }
        }
        if (error instanceof ApiError) {
            throw error;
        }
        throw new ApiError(
            500,
            'Subscription created but failed to synchronize package or notification schedule',
            [
                {
                    field: 'clientId',
                    message:
                        'Client package snapshot could not be updated after subscription create',
                    code: 'SUBSCRIPTION_SNAPSHOT_SYNC_FAILED',
                },
            ],
            error?.stack
        );
    } finally {
        try {
            await session?.endSession();
        } catch {
            // Do not replace the API result with driver cleanup details.
        }
    }

    return mapClientSubscriptionToPublic(created);
};

const UPDATE_ERROR_DETAILS = Object.freeze({
    [SUBSCRIPTION_UPDATE_ERROR_CODES.NOT_FOUND]: {
        status: 404,
        message: 'Subscription not found',
    },
    [SUBSCRIPTION_UPDATE_ERROR_CODES.EDIT_WINDOW_EXPIRED]: {
        status: 409,
        message: 'The subscription edit window has expired',
    },
    [SUBSCRIPTION_UPDATE_ERROR_CODES.INVALID_START_DATE]: {
        status: 409,
        message: 'Subscription start date is invalid',
    },
    [SUBSCRIPTION_UPDATE_ERROR_CODES.ALREADY_EXPIRED]: {
        status: 409,
        message: 'Subscription has already expired',
    },
    [SUBSCRIPTION_UPDATE_ERROR_CODES.COMPLETED]: {
        status: 409,
        message: 'Completed subscriptions cannot be updated',
    },
    [SUBSCRIPTION_UPDATE_ERROR_CODES.CANCELLED]: {
        status: 409,
        message: 'Cancelled subscriptions cannot be updated',
    },
    [SUBSCRIPTION_UPDATE_ERROR_CODES.ONGOING_NOT_ELIGIBLE]: {
        status: 409,
        message: 'Ongoing subscriptions are not eligible for package updates',
    },
    [SUBSCRIPTION_UPDATE_ERROR_CODES.CLIENT_NOT_OWNED]: {
        status: 403,
        message: 'You do not have access to this client',
    },
    [SUBSCRIPTION_UPDATE_ERROR_CODES.UPDATE_CONFLICT]: {
        status: 409,
        message: 'Subscription changed during the update; reload and try again',
    },
});

const subscriptionUpdateError = (code, daysUntilEnd) => {
    const detail = UPDATE_ERROR_DETAILS[code];
    return new ApiError(detail.status, detail.message, [
        {
            field: code === SUBSCRIPTION_UPDATE_ERROR_CODES.CLIENT_NOT_OWNED ? 'clientId' : 'subscription',
            message: detail.message,
            code,
            ...(Number.isFinite(daysUntilEnd) ? { daysUntilEnd } : {}),
        },
    ]);
};

const assertTransactionSupport = () => {
    let topologyType;
    try {
        topologyType =
            mongoose.connection.getClient()?.topology?.description?.type;
    } catch {
        topologyType = null;
    }
    if (!['ReplicaSetWithPrimary', 'Sharded'].includes(topologyType)) {
        throw new ApiError(
            503,
            'Subscription updates are unavailable on this MongoDB topology',
            [
                {
                    field: 'subscription',
                    message: 'Atomic subscription updates require MongoDB transactions',
                    code: SUBSCRIPTION_UPDATE_ERROR_CODES.TRANSACTION_UNAVAILABLE,
                },
            ]
        );
    }
};

/**
 * Update the current active subscription in place. Subscription, audit, and
 * legacy snapshot writes share one MongoDB transaction; the compare-and-swap
 * filter prevents a concurrent update from overwriting a newer value.
 */
const updateSubscription = async ({
    trainerId,
    clientId,
    actorId = trainerId,
    packageDuration,
    now = new Date(),
}) => {
    if (!PACKAGE_DURATION_VALUES.includes(packageDuration)) {
        throw new ApiError(400, 'Invalid package duration', [
            {
                field: 'packageDuration',
                message: `Package duration must be one of: ${PACKAGE_DURATION_VALUES.join(', ')}`,
                code: SUBSCRIPTION_UPDATE_ERROR_CODES.INVALID_DURATION,
            },
        ]);
    }

    assertTransactionSupport();
    let session;
    let updated;
    // withTransaction may retry its callback. Retain the first observed state
    // so a stale concurrent request cannot turn into a fresh update on retry.
    let expectedSubscriptionState;

    try {
        session = await mongoose.startSession();
        await session.withTransaction(async () => {
            updated = null;
            await loadClientForCoachMutation(clientId, trainerId, {
                session,
                ownershipErrorCode: SUBSCRIPTION_UPDATE_ERROR_CODES.CLIENT_NOT_OWNED,
            });

            let current = await ClientSubscription.findOne({
                trainerId,
                clientId,
                status: 'active',
            }).session(session);

            if (!current) {
                const latest = await ClientSubscription.findOne({
                    trainerId,
                    clientId,
                })
                    .sort({ startDate: -1, createdAt: -1 })
                    .session(session);
                const code =
                    latest?.status === 'completed'
                        ? SUBSCRIPTION_UPDATE_ERROR_CODES.COMPLETED
                        : latest?.status === 'cancelled'
                          ? SUBSCRIPTION_UPDATE_ERROR_CODES.CANCELLED
                          : SUBSCRIPTION_UPDATE_ERROR_CODES.NOT_FOUND;
                throw subscriptionUpdateError(code);
            }

            if (!expectedSubscriptionState) {
                expectedSubscriptionState = captureSubscriptionUpdateState(current);
            } else if (
                !matchesSubscriptionUpdateState(current, expectedSubscriptionState)
            ) {
                throw subscriptionUpdateError(
                    SUBSCRIPTION_UPDATE_ERROR_CODES.UPDATE_CONFLICT
                );
            }

            const eligibility = resolveSubscriptionUpdateEligibility(current, now);
            if (!eligibility.eligible) {
                throw subscriptionUpdateError(
                    eligibility.code,
                    eligibility.daysUntilEnd
                );
            }

            const previousPackageDuration = current.packageDuration;
            const previousEndDate = current.endDate ?? null;
            const startDate = current.startDate;
            const endDate = buildSubscriptionEndDate({
                packageDuration,
                startDate,
            });

            // A shorter corrected duration may produce an end date that is
            // already past. Compare UTC calendar days, matching expiry rules,
            // and reject before mutating the subscription, audit, or snapshot.
            if (
                endDate != null &&
                utcCalendarDayMs(endDate) < utcCalendarDayMs(now)
            ) {
                throw new ApiError(409, 'Updated subscription end date is in the past', [
                    {
                        field: 'packageDuration',
                        message: 'The selected duration would end before today',
                        code: SUBSCRIPTION_UPDATE_ERROR_CODES.END_DATE_IN_PAST,
                    },
                ]);
            }

            const compareAndSwap = {
                _id: current._id,
                trainerId,
                clientId,
                status: 'active',
                packageDuration: previousPackageDuration,
                startDate,
                endDate: previousEndDate,
            };
            if (current.__v != null) {
                compareAndSwap.__v = current.__v;
            }

            updated = await ClientSubscription.findOneAndUpdate(
                compareAndSwap,
                {
                    $set: { packageDuration, endDate },
                    $inc: { __v: 1 },
                },
                { returnDocument: 'after', runValidators: true, session }
            );

            if (!updated) {
                throw subscriptionUpdateError(
                    SUBSCRIPTION_UPDATE_ERROR_CODES.UPDATE_CONFLICT
                );
            }

            await ClientSubscriptionAudit.create(
                [
                    {
                        subscriptionId: current._id,
                        trainerId,
                        clientId,
                        previousPackageDuration,
                        newPackageDuration: packageDuration,
                        previousEndDate,
                        newEndDate: endDate,
                        actorId,
                        modifiedAt: now,
                    },
                ],
                { session }
            );

            await syncUserPackageSnapshotFromSubscription(clientId, updated, {
                session,
            });
            await syncSubscriptionSchedule(updated, { session });
        });
    } catch (error) {
        if (error instanceof ApiError) {
            throw error;
        }
        // Do not expose MongoDB or transaction internals in the API response.
        throw new ApiError(500, 'Failed to update subscription');
    } finally {
        try {
            await session?.endSession();
        } catch {
            // Do not replace the API result with driver cleanup details.
        }
    }

    return mapClientSubscriptionToPublic(updated);
};

/**
 * Active subscription for trainer/client (read-only; no status mutation).
 *
 * @param {{ trainerId: string, clientId: string }} params
 * @returns {Promise<object|null>}
 */
const getCurrentSubscription = async ({ trainerId, clientId }) => {
    await loadClientForCoachMutation(clientId, trainerId);

    const active = await findActiveSubscription(trainerId, clientId);
    if (!active) {
        return null;
    }

    return mapClientSubscriptionToPublic(active);
};

/**
 * Paginated subscription history (all statuses), newest first.
 *
 * @param {{ trainerId: string, clientId: string, page?: number, limit?: number }} params
 * @returns {Promise<{ subscriptions: object[], pagination: object }>}
 */
const getSubscriptionHistory = async ({
    trainerId,
    clientId,
    page = 1,
    limit = 10,
}) => {
    await loadClientForCoachMutation(clientId, trainerId);

    const pageNum = Math.max(1, Number(page) || 1);
    const limitNum = Math.max(1, Number(limit) || 10);
    const skip = (pageNum - 1) * limitNum;

    const filter = { trainerId, clientId };

    const [total, rows] = await Promise.all([
        ClientSubscription.countDocuments(filter),
        ClientSubscription.find(filter)
            .sort({ startDate: -1, createdAt: -1 })
            .skip(skip)
            .limit(limitNum),
    ]);

    return {
        subscriptions: rows.map((row) => mapClientSubscriptionToPublic(row)),
        pagination: {
            page: pageNum,
            limit: limitNum,
            total,
            pages: Math.ceil(total / limitNum) || 0,
        },
    };
};

/**
 * Cancel the current (non-expired) active subscription, or complete if already expired.
 *
 * @param {{ trainerId: string, clientId: string }} params
 * @returns {Promise<object>}
 */
const cancelSubscription = async ({ trainerId, clientId }) => {
    assertTransactionSupport();
    let cancelled;
    let session;

    try {
        session = await mongoose.startSession();
        await session.withTransaction(async () => {
            cancelled = null;
            const client = await loadClientForCoachMutation(clientId, trainerId, { session });
            assertClientActiveForNewActivity(client);

            const active = await ClientSubscription.findOne({
                trainerId,
                clientId,
                status: 'active',
            }).session(session);

            if (!active) {
                throw new ApiError(404, 'Active subscription not found', [
                    {
                        field: 'clientId',
                        message: 'No active subscription to cancel',
                        code: 'ACTIVE_SUBSCRIPTION_NOT_FOUND',
                    },
                ]);
            }

            const nextStatus = isSubscriptionDateExpired(active) ? 'completed' : 'cancelled';
            cancelled = await ClientSubscription.findOneAndUpdate(
                { _id: active._id, status: 'active' },
                { $set: { status: nextStatus }, $inc: { __v: 1 } },
                { returnDocument: 'after', session }
            );
            if (!cancelled) {
                throw new ApiError(404, 'Active subscription not found', [
                    {
                        field: 'clientId',
                        message: 'No active subscription to cancel',
                        code: 'ACTIVE_SUBSCRIPTION_NOT_FOUND',
                    },
                ]);
            }

            await cancelPendingSubscriptionJobs({ subscriptionId: cancelled._id }, { session });
            await clearUserPackageSnapshotIfMatchesSubscription(clientId, cancelled, { session });
        });
    } catch (error) {
        if (error instanceof ApiError) {
            throw error;
        }
        throw new ApiError(500, 'Failed to cancel subscription');
    } finally {
        try {
            await session?.endSession();
        } catch {
            // Do not replace the API result with driver cleanup details.
        }
    }

    return mapClientSubscriptionToPublic(cancelled);
};

export default {
    createSubscription,
    updateSubscription,
    getCurrentSubscription,
    getSubscriptionHistory,
    cancelSubscription,
};
