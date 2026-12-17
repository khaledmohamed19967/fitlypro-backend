import mongoose from 'mongoose';
import { randomUUID } from 'node:crypto';
import config from '../../config/index.js';
import { ApiError } from '../../utils/ApiError.js';
import {
    isValidClientObjectId,
    loadClientForCoachMutation,
} from '../clients/client.access.js';
import ClientFile from './client-file.model.js';
import ClientFolder from './client-folder.model.js';
import UploadAttempt from './upload-attempt.model.js';
import PromotionOperation from './promotion-operation.model.js';
import DeletionOperation from './deletion-operation.model.js';
import DeletionOperationItem from './deletion-operation-item.model.js';
import {
    acquireDeletionLease,
    assertParentFolderHierarchyActive,
    assertTransactionSupport,
    collectDeletionItems,
    legacyUploadHold,
    markDeletionRetryable,
    processDeletionItems,
    releaseDeletionLeaseForContinuation,
    runTransaction,
} from './client-deletion.helpers.js';

const assertValidFileId = (fileId) => {
    if (
        !mongoose.Types.ObjectId.isValid(fileId) ||
        new mongoose.Types.ObjectId(fileId).toString() !== String(fileId)
    ) {
        throw new ApiError(400, 'Invalid file ID');
    }
};

const loadOwnedClient = async (clientId, trainerId) => {
    if (!isValidClientObjectId(clientId)) {
        throw new ApiError(400, 'Invalid client ID');
    }
    return loadClientForCoachMutation(clientId, trainerId);
};

const buildCompletedResult = (operation) => {
    const objectsDeleted = operation.objectsDeleted ?? operation.verifiedItemCount;
    return {
        fileId: String(operation.rootFile),
        operationId: operation.deletionOperationId,
        state: 'completed',
        complete: true,
        continuationRequired: false,
        processedItems: objectsDeleted,
        remainingItems: 0,
        filesDeleted: operation.fileCount ?? 1,
        objectsDeleted,
    };
};

const handleBeginDuplicateRace = async ({ fileId, trainerId, clientId }) => {
    const completed = await DeletionOperation.findOne({
        trainer: trainerId,
        client: clientId,
        scopeType: 'file',
        rootFile: fileId,
        state: 'completed',
    }).sort({ updatedAt: -1 });
    if (completed) {
        return { file: null, operation: null, completedResult: buildCompletedResult(completed) };
    }

    const activeOp = await DeletionOperation.findOne({
        trainer: trainerId,
        client: clientId,
        scopeType: 'file',
        rootFile: fileId,
        active: true,
    });
    if (activeOp) {
        if (activeOp.leaseUntil && activeOp.leaseUntil > new Date()) {
            throw new ApiError(409, 'Deletion is already in progress; retry shortly');
        }
        const file = await ClientFile.findOne({
            _id: fileId,
            trainer: trainerId,
            client: clientId,
        });
        if (!file) {
            throw new ApiError(409, 'File deletion state changed; retry shortly');
        }
        return { file, operation: activeOp, completedResult: null };
    }

    const file = await ClientFile.findOne({
        _id: fileId,
        trainer: trainerId,
        client: clientId,
    });
    if (file?.folder != null) {
        const folder = await ClientFolder.findOne({
            _id: file.folder,
            trainer: trainerId,
            client: clientId,
        });
        if (folder?.deletionStatus === 'deleting') {
            throw new ApiError(409, 'Folder is being deleted; retry after deletion completes');
        }
    }

    throw new ApiError(409, 'File deletion conflicted with another operation; retry shortly');
};

export const beginFileDeletion = async ({ fileId, trainerId, clientId }) => {
    let file = null;
    let operation = null;
    let completedResult = null;

    try {
        await runTransaction(async (session) => {
            file = null;
            operation = null;
            completedResult = null;

            const completed = await DeletionOperation.findOne({
                trainer: trainerId,
                client: clientId,
                scopeType: 'file',
                rootFile: fileId,
                state: 'completed',
            }).sort({ updatedAt: -1 }).session(session);

            if (completed) {
                completedResult = buildCompletedResult(completed);
                return;
            }

            file = await ClientFile.findOne({
                _id: fileId,
                trainer: trainerId,
                client: clientId,
            }).session(session);
            if (!file) {
                throw new ApiError(404, 'File not found');
            }

            if (file.folder != null) {
                await assertParentFolderHierarchyActive({
                    folderId: file.folder,
                    trainerId,
                    clientId,
                    session,
                });
            }

            const crossScopeAttempt = await UploadAttempt.exists({
                file: file._id,
                $or: [
                    { trainer: { $ne: trainerId } },
                    { client: { $ne: clientId } },
                ],
            }).session(session);
            if (crossScopeAttempt) {
                throw new ApiError(409, 'Upload attempt history contains inconsistent ownership');
            }

            operation = await DeletionOperation.findOne({
                trainer: trainerId,
                client: clientId,
                scopeType: 'file',
                rootFile: file._id,
                active: true,
            }).session(session);

            if (!operation) {
                [operation] = await DeletionOperation.create([{
                    deletionOperationId: randomUUID(),
                    trainer: trainerId,
                    client: clientId,
                    scopeType: 'file',
                    rootFolder: null,
                    rootFile: file._id,
                    state: 'enumerating',
                    active: true,
                    startedAt: new Date(),
                }], { session });
            }

            await collectDeletionItems({
                files: [file],
                operation,
                trainerId,
                clientId,
                session,
            });

            const attemptResult = await UploadAttempt.updateMany(
                {
                    file: file._id,
                    trainer: trainerId,
                    client: clientId,
                    $or: [
                        { deletionOperationId: null },
                        { deletionOperationId: operation.deletionOperationId },
                    ],
                },
                {
                    $set: {
                        deletionOperation: operation._id,
                        deletionOperationId: operation.deletionOperationId,
                    },
                },
                { session }
            );
            const totalAttempts = await UploadAttempt.countDocuments({
                file: file._id,
                trainer: trainerId,
                client: clientId,
            }).session(session);
            if (attemptResult.matchedCount !== totalAttempts) {
                throw new ApiError(409, 'Upload attempts changed during deletion claim');
            }
        }, 'Could not durably claim the file for deletion; no R2 objects were changed');
    } catch (error) {
        if (error?.causeCode === 11000) {
            return handleBeginDuplicateRace({ fileId, trainerId, clientId });
        }
        throw error;
    }

    return { file, operation, completedResult };
};

export const processFileDeletion = async ({
    operation,
    leaseToken,
    trainerId,
    clientId,
    limit = config.clientFiles.deletionBatchSize,
}) => {
    const processedItems = await processDeletionItems({
        operation,
        leaseToken,
        trainerId,
        clientId,
        limit,
    });
    const remainingItems = await DeletionOperationItem.countDocuments({
        deletionOperation: operation._id,
        trainer: trainerId,
        client: clientId,
        state: { $nin: ['verified', 'legacy_deleted'] },
    });
    return {
        processedItems,
        remainingItems,
        completedItems: operation.itemCount - remainingItems,
    };
};

export const finalizeFileDeletion = async ({
    operation,
    leaseToken,
    expectedVersion,
    file,
    trainerId,
    clientId,
}) => {
    let deletedFileCount = 0;

    await runTransaction(async (session) => {
        const currentOperation = await DeletionOperation.findOne({
            _id: operation._id,
            trainer: trainerId,
            client: clientId,
            scopeType: 'file',
            rootFile: file._id,
            active: true,
            leaseToken,
            leaseUntil: { $gt: new Date() },
            ...(expectedVersion !== undefined ? { version: expectedVersion } : {}),
        }).select('+leaseToken').session(session);
        if (!currentOperation) {
            throw new ApiError(409, 'Deletion operation lease is no longer current');
        }

        const currentFile = await ClientFile.findOne({
            _id: file._id,
            trainer: trainerId,
            client: clientId,
        }).session(session);
        if (!currentFile) {
            throw new ApiError(409, 'File metadata changed during deletion; retry');
        }
        if (String(currentFile.folder ?? '') !== String(file.folder ?? '')) {
            throw new ApiError(409, 'File folder association changed during deletion; retry');
        }
        if (currentFile.folder != null) {
            await assertParentFolderHierarchyActive({
                folderId: currentFile.folder,
                trainerId,
                clientId,
                session,
            });
        }

        const allItems = await DeletionOperationItem.find({
            deletionOperation: currentOperation._id,
            trainer: trainerId,
            client: clientId,
        }).session(session);
        if (allItems.some((item) => !['verified', 'legacy_deleted'].includes(item.state))) {
            throw new ApiError(409, 'Some permanent destinations remain unresolved');
        }

        const itemKeys = new Set(allItems.map((item) => item.destinationKey));
        if (currentFile.storageKey && !itemKeys.has(currentFile.storageKey)) {
            throw new ApiError(409, 'File destination changed during deletion; metadata was retained');
        }

        const crossScopePromotions = await PromotionOperation.exists({
            file: currentFile._id,
            $or: [
                { trainer: { $ne: trainerId } },
                { client: { $ne: clientId } },
            ],
        }).session(session);
        if (crossScopePromotions) {
            throw new ApiError(409, 'Promotion history contains inconsistent ownership');
        }

        const promotions = await PromotionOperation.find({
            file: currentFile._id,
            trainer: trainerId,
            client: clientId,
        }).session(session);
        for (const promotion of promotions) {
            if (!itemKeys.has(promotion.destinationKey)) {
                throw new ApiError(409, 'A promotion destination was omitted from deletion fencing');
            }
            if (promotion.state !== 'destination_fenced') {
                promotion.transitionTo('destination_fenced');
                promotion.active = false;
                promotion.leaseToken = null;
                promotion.leaseUntil = null;
                await promotion.save({ session });
            }
        }

        const attemptCount = await UploadAttempt.countDocuments({
            file: currentFile._id,
            trainer: trainerId,
            client: clientId,
            deletionOperationId: currentOperation.deletionOperationId,
        }).session(session);
        const totalAttempts = await UploadAttempt.countDocuments({
            file: currentFile._id,
            trainer: trainerId,
            client: clientId,
        }).session(session);
        if (attemptCount !== totalAttempts) {
            throw new ApiError(409, 'An upload attempt was not durably associated with this deletion');
        }

        if (currentOperation.state === 'fencing' || currentOperation.state === 'outcome_unknown') {
            currentOperation.transitionTo('metadata_pending');
        } else if (currentOperation.state !== 'metadata_pending') {
            throw new ApiError(409, 'Deletion operation is not ready to remove metadata');
        }

        currentOperation.verifiedItemCount = allItems.length;
        currentOperation.folderCount = 0;
        currentOperation.fileCount = 1;
        currentOperation.objectsDeleted = allItems.length;
        await currentOperation.save({ session });

        const deleteResult = await ClientFile.deleteOne(
            { _id: currentFile._id, trainer: trainerId, client: clientId },
            { session }
        );
        deletedFileCount = deleteResult.deletedCount;
        if (deletedFileCount !== 1) {
            throw new ApiError(409, 'File changed during deletion; retry');
        }

        currentOperation.transitionTo('completed');
        currentOperation.active = false;
        currentOperation.completedAt = new Date();
        currentOperation.leaseToken = null;
        currentOperation.leaseUntil = null;
        await currentOperation.save({ session });
    }, 'File metadata could not be removed after destination fencing; retry deletion');

    return { filesDeleted: deletedFileCount };
};

export const deleteClientFile = async ({ trainerId, clientId, fileId }) => {
    await loadOwnedClient(clientId, trainerId);
    assertValidFileId(fileId);
    assertTransactionSupport();

    const { file, operation, completedResult } = await beginFileDeletion({
        fileId,
        trainerId,
        clientId,
    });
    if (completedResult) return completedResult;

    const items = await DeletionOperationItem.find({
        deletionOperation: operation._id,
        trainer: trainerId,
        client: clientId,
    });
    await legacyUploadHold({ files: [file], items });

    const leaseToken = await acquireDeletionLease({
        operation,
        trainerId,
        clientId,
    });

    try {
        const leasedOperation = await DeletionOperation.findById(operation._id).select('version');
        const expectedVersion = leasedOperation?.version;

        const { processedItems, remainingItems, completedItems } = await processFileDeletion({
            operation,
            leaseToken,
            trainerId,
            clientId,
        });

        if (remainingItems > 0) {
            await releaseDeletionLeaseForContinuation({
                operation,
                leaseToken,
                trainerId,
                clientId,
            });
            return {
                fileId: String(file._id),
                operationId: operation.deletionOperationId,
                state: 'fencing',
                complete: false,
                continuationRequired: true,
                processedItems,
                remainingItems,
                filesDeleted: 0,
                objectsDeleted: completedItems,
            };
        }

        const deleted = await finalizeFileDeletion({
            operation,
            leaseToken,
            expectedVersion,
            file,
            trainerId,
            clientId,
        });

        return {
            ...deleted,
            fileId: String(file._id),
            operationId: operation.deletionOperationId,
            state: 'completed',
            complete: true,
            continuationRequired: false,
            processedItems,
            remainingItems: 0,
            objectsDeleted: items.length,
        };
    } catch (error) {
        await markDeletionRetryable({
            operationId: operation._id,
            leaseToken,
            trainerId,
            clientId,
            category: 'DELETION_OPERATION_UNRESOLVED',
        });
        throw error;
    }
};

export const __testables = {
    beginFileDeletion,
    processFileDeletion,
    finalizeFileDeletion,
};

export default {
    deleteClientFile,
};
