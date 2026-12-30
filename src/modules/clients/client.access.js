import mongoose from 'mongoose';
import User from '../users/user.model.js';
import { ApiError } from '../../utils/ApiError.js';

export const isValidClientObjectId = (clientId) =>
    mongoose.Types.ObjectId.isValid(clientId) &&
    new mongoose.Types.ObjectId(clientId).toString() === String(clientId);

const toOwnershipId = (value) => {
    if (typeof value !== 'string' && !(value instanceof mongoose.Types.ObjectId)) {
        return null;
    }
    const id = String(value);
    return isValidClientObjectId(id) ? id : null;
};

/**
 * True only when `client.trainer` matches a valid `trainerId`.
 * Accepts `client.trainer` as an ObjectId or a populated trainer document.
 *
 * @param {import('mongoose').Document|object|null} client
 * @param {string|import('mongoose').Types.ObjectId} trainerId
 * @returns {boolean}
 */
export const isClientOwnedByTrainer = (client, trainerId) => {
    const callerId = toOwnershipId(trainerId);
    const assigned = client?.trainer;
    const ownerId = toOwnershipId(
        assigned instanceof mongoose.Document ? assigned._id : assigned
    );
    return Boolean(callerId && ownerId && callerId === ownerId);
};

/**
 * Fail-closed trainer ownership check for a loaded client.
 * Unassigned clients and callers without a valid trainer ID are denied.
 *
 * @param {import('mongoose').Document} client
 * @param {string|import('mongoose').Types.ObjectId} trainerId
 * @param {string} [ownershipErrorCode]
 */
export const assertClientOwnedByTrainer = (client, trainerId, ownershipErrorCode) => {
    if (!isClientOwnedByTrainer(client, trainerId)) {
        throw new ApiError(
            403,
            'You do not have access to this client',
            ownershipErrorCode
                ? [
                      {
                          field: 'clientId',
                          message: 'Client is not owned by the authenticated trainer',
                          code: ownershipErrorCode,
                      },
                  ]
                : []
        );
    }
};

/**
 * Load a client user the coach may mutate (trainer ownership).
 *
 * @param {string} clientId
 * @param {string} trainerId
 */
export const loadClientForCoachMutation = async (
    clientId,
    trainerId,
    { session, ownershipErrorCode } = {}
) => {
    if (!isValidClientObjectId(clientId)) {
        throw new ApiError(400, 'Invalid client ID');
    }

    let clientQuery = User.findOne({
        _id: clientId,
        role: 'client',
    });
    if (session) {
        clientQuery = clientQuery.session(session);
    }
    const client = await clientQuery;

    if (!client) {
        throw new ApiError(404, 'Client not found');
    }

    assertClientOwnedByTrainer(client, trainerId, ownershipErrorCode);

    return client;
};

/**
 * Block new assignments / invitations for deactivated clients.
 *
 * @param {import('mongoose').Document} client
 */
export const assertClientActiveForNewActivity = (client) => {
    if (!client.isActive) {
        throw new ApiError(403, 'Client is deactivated', [
            {
                field: 'clientId',
                message: 'Client is deactivated',
                code: 'CLIENT_DEACTIVATED',
            },
        ]);
    }
};
