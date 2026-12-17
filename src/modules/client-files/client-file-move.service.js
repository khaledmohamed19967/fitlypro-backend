import mongoose from 'mongoose';
import { ApiError } from '../../utils/ApiError.js';
import {
    isValidClientObjectId,
    loadClientForCoachMutation,
} from '../clients/client.access.js';
import ClientFile from './client-file.model.js';
import UploadAttempt from './upload-attempt.model.js';
import PromotionOperation from './promotion-operation.model.js';
import {
    assertParentFolderHierarchyActive,
    assertTransactionSupport,
    hasActiveFileDeletion,
    runTransaction,
} from './client-deletion.helpers.js';
import { resolveListingUploadStates } from './client-file-list.service.js';
import { toPublicClientFileListItem } from './client-file.presenter.js';

const ACTIVE_ATTEMPT_CONFIRM_STATES = Object.freeze([
    'object_verified',
    'promotion_pending',
]);
const PENDING_UNRESOLVED_PROMOTION_STATES = Object.freeze([
    'allocated',
    'copying',
    'outcome_unknown',
    'verified',
]);
const IN_FLIGHT_PROMOTION_STATES = Object.freeze([
    'allocated',
    'copying',
    'outcome_unknown',
]);

const assertValidObjectId = (value, label) => {
    if (
        !mongoose.Types.ObjectId.isValid(value) ||
        new mongoose.Types.ObjectId(value).toString() !== String(value)
    ) {
        throw new ApiError(400, `Invalid ${label}`);
    }
};

const assertNoConflictingOperations = async ({ file, trainerId, clientId, session }) => {
    const now = new Date();

    if (await hasActiveFileDeletion({ trainerId, clientId, fileId: file._id, session })) {
        throw new ApiError(409, 'File is being deleted; retry after deletion completes');
    }

    const crossScopeAttempt = await UploadAttempt.exists({
        file: file._id,
        $or: [{ trainer: { $ne: trainerId } }, { client: { $ne: clientId } }],
    }).session(session);
    if (crossScopeAttempt) {
        throw new ApiError(409, 'Upload attempt history contains inconsistent ownership');
    }

    const blockingAttempt = await UploadAttempt.exists({
        file: file._id,
        trainer: trainerId,
        client: clientId,
        $or: [
            { deletionOperationId: { $ne: null } },
            { claimUntil: { $gt: now } },
            { state: { $in: ACTIVE_ATTEMPT_CONFIRM_STATES } },
        ],
    }).session(session);
    if (blockingAttempt) {
        throw new ApiError(
            409,
            'File upload confirmation or deletion is in progress; retry after it completes'
        );
    }

    const crossScopePromotion = await PromotionOperation.exists({
        file: file._id,
        $or: [{ trainer: { $ne: trainerId } }, { client: { $ne: clientId } }],
    }).session(session);
    if (crossScopePromotion) {
        throw new ApiError(409, 'Promotion history contains inconsistent ownership');
    }

    const promotionStates =
        file.status === 'pending' ? PENDING_UNRESOLVED_PROMOTION_STATES : IN_FLIGHT_PROMOTION_STATES;
    const blockingPromotion = await PromotionOperation.exists({
        file: file._id,
        trainer: trainerId,
        client: clientId,
        $or: [
            { active: true },
            { state: { $in: promotionStates } },
        ],
    }).session(session);
    if (blockingPromotion) {
        throw new ApiError(
            409,
            'File has an active or unresolved promotion operation; retry after it completes'
        );
    }
};

/**
 * Move an existing ClientFile (pending, failed, or uploaded) to another folder or client root.
 * Metadata-only transaction; performs zero R2 operations and never generates signed URLs.
 */
export const moveClientFile = async ({ trainerId, clientId, fileId, folderId }) => {
    if (!isValidClientObjectId(clientId)) {
        throw new ApiError(400, 'Invalid client ID');
    }
    assertValidObjectId(fileId, 'file ID');

    const destinationFolderId = folderId == null ? null : String(folderId);
    if (destinationFolderId !== null) {
        assertValidObjectId(destinationFolderId, 'folder ID');
    }

    await loadClientForCoachMutation(clientId, trainerId);
    assertTransactionSupport();

    let resultFile = null;

    try {
        await runTransaction(async (session) => {
            const file = await ClientFile.findOne({
                _id: fileId,
                trainer: trainerId,
                client: clientId,
            }).session(session);
            if (!file) {
                throw new ApiError(404, 'File not found');
            }

            await assertNoConflictingOperations({ file, trainerId, clientId, session });

            if (file.folder != null) {
                await assertParentFolderHierarchyActive({
                    folderId: file.folder,
                    trainerId,
                    clientId,
                    session,
                });
            }

            const currentFolderId = file.folder == null ? null : String(file.folder);
            if (currentFolderId === destinationFolderId) {
                resultFile = file;
                return;
            }

            if (destinationFolderId !== null) {
                await assertParentFolderHierarchyActive({
                    folderId: destinationFolderId,
                    trainerId,
                    clientId,
                    session,
                    missingStatus: 404,
                    missingMessage: 'Folder not found',
                });
            }

            if (file.status === 'pending') {
                const duplicatePending = await ClientFile.exists({
                    trainer: trainerId,
                    client: clientId,
                    folder: destinationFolderId,
                    name: file.name,
                    status: 'pending',
                    _id: { $ne: file._id },
                }).session(session);
                if (duplicatePending) {
                    throw new ApiError(
                        409,
                        'A pending upload with this file name already exists in the destination folder'
                    );
                }

                await UploadAttempt.updateMany(
                    {
                        file: file._id,
                        trainer: trainerId,
                        client: clientId,
                        state: { $in: ['issued', 'outcome_unknown'] },
                    },
                    { $set: { folder: destinationFolderId } },
                    { session }
                );
            }

            const updated = await ClientFile.findOneAndUpdate(
                {
                    _id: file._id,
                    trainer: trainerId,
                    client: clientId,
                    folder: file.folder ?? null,
                    status: file.status,
                },
                { $set: { folder: destinationFolderId } },
                { returnDocument: 'after', runValidators: true, session }
            );
            if (!updated) {
                throw new ApiError(409, 'File changed concurrently during move; retry');
            }
            resultFile = updated;
        }, 'Could not move the file; reload and retry');
    } catch (error) {
        if (error?.causeCode === 11000) {
            throw new ApiError(
                409,
                'A pending upload with this file name already exists in the destination folder'
            );
        }
        throw error;
    }

    const [uploadState] = await resolveListingUploadStates([resultFile], {
        trainerId,
        clientId,
    });

    return {
        file: toPublicClientFileListItem(resultFile, null, uploadState),
    };
};

export default { moveClientFile };
