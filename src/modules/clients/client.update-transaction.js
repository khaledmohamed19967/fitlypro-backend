import mongoose from 'mongoose';
import { ApiError } from '../../utils/ApiError.js';

const hasErrorLabel = (error, label) =>
    typeof error?.hasErrorLabel === 'function'
        ? error.hasErrorLabel(label)
        : error?.errorLabels?.includes?.(label) === true;

export const assertClientUpdateTransactionSupport = () => {
    let topologyType;
    try {
        topologyType = mongoose.connection.getClient()?.topology?.description?.type;
    } catch {
        topologyType = null;
    }
    if (!['ReplicaSetWithPrimary', 'Sharded'].includes(topologyType)) {
        throw new ApiError(
            503,
            'Client updates with nutrition fields require MongoDB transactions'
        );
    }
};

/** True when the transaction may have been committed despite the error. */
export const isClientUpdateOutcomeUnknown = (error) =>
    error?.clientUpdateOutcomeUnknown === true;

const mapClientUpdateError = (error, commitAttempted) => {
    const transient = hasErrorLabel(error, 'TransientTransactionError');
    if (
        hasErrorLabel(error, 'UnknownTransactionCommitResult') ||
        (commitAttempted && !transient)
    ) {
        const unknown = new ApiError(
            503,
            'Client update outcome is unknown; verify the client before retrying'
        );
        unknown.clientUpdateOutcomeUnknown = true;
        unknown.cause = error;
        return unknown;
    }
    if (error instanceof ApiError) {
        return error;
    }
    if (error?.name === 'ValidationError') {
        return new ApiError(
            400,
            'Validation failed',
            Object.values(error.errors ?? {}).map((item) => ({
                field: item.path,
                message: item.message,
            }))
        );
    }
    if (error?.code === 11000) {
        return new ApiError(
            409,
            'Client was updated by another request; please retry'
        );
    }
    return error;
};

/**
 * Run client update writes in one MongoDB transaction.
 * `callback` may run more than once and must reload its documents each time.
 *
 * @template T
 * @param {(session: import('mongoose').ClientSession) => Promise<T>} callback
 * @returns {Promise<T>}
 */
export const runClientUpdateTransaction = async (callback) => {
    assertClientUpdateTransactionSupport();

    let session;
    let result;
    let commitAttempted = false;
    try {
        session = await mongoose.startSession();
        await session.withTransaction(async () => {
            commitAttempted = false;
            result = undefined;
            result = await callback(session);
            commitAttempted = true;
        });
        return result;
    } catch (error) {
        throw mapClientUpdateError(error, commitAttempted);
    } finally {
        try {
            await session?.endSession();
        } catch {
            // Do not replace the API result with driver cleanup details.
        }
    }
};
