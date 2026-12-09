import mongoose from 'mongoose';
import { randomUUID } from 'node:crypto';
import ClientFile from './client-file.model.js';
import ClientFolder from './client-folder.model.js';
import UploadAttempt from './upload-attempt.model.js';
import PromotionOperation from './promotion-operation.model.js';
import DeletionOperation from './deletion-operation.model.js';
import DeletionOperationItem from './deletion-operation-item.model.js';
import config from '../../config/index.js';
import r2Storage from '../../integrations/cloudflare-r2/r2.storage.js';
import { ApiError } from '../../utils/ApiError.js';
import {
    isValidClientObjectId,
    loadClientForCoachMutation,
} from '../clients/client.access.js';
import {
    HEAD_CHECK_CONCURRENCY,
    ID_BATCH_SIZE,
    R2_BATCH_SIZE,
    acquireDeletionLease,
    activeFolderFilter,
    assertTransactionSupport,
    chunksOf,
    collectDeletionItems,
    findActiveDeletingFileIds,
    legacyUploadHold,
    markDeletionRetryable,
    processDeletionItems,
    releaseDeletionLeaseForContinuation,
    runTransaction,
    touchFolderForMutation,
} from './client-deletion.helpers.js';

const assertValidFolderId = (folderId) => {
    if (
        !mongoose.Types.ObjectId.isValid(folderId) ||
        new mongoose.Types.ObjectId(folderId).toString() !== String(folderId)
    ) {
        throw new ApiError(400, 'Invalid folder ID');
    }
};

const loadOwnedClient = async (clientId, trainerId) => {
    if (!isValidClientObjectId(clientId)) {
        throw new ApiError(400, 'Invalid client ID');
    }
    return loadClientForCoachMutation(clientId, trainerId);
};

const findOwnedFolder = async ({ folderId, clientId, trainerId }) => {
    return findOwnedFolderInSession({ folderId, clientId, trainerId });
};

const findOwnedFolderInSession = async ({ folderId, clientId, trainerId, session }) => {
    let query = ClientFolder.findOne({
        _id: folderId,
        trainer: trainerId,
        client: clientId,
    }).select('+deletionAttemptId');
    if (session) query = query.session(session);
    const folder = await query;
    if (!folder) throw new ApiError(404, 'Folder not found');
    return folder;
};

const assertFolderActive = (folder) => {
    if (folder.deletionStatus === 'deleting') {
        throw new ApiError(409, 'Folder is being deleted; retry the deletion operation');
    }
};

const resolveParent = async ({ parentId, clientId, trainerId }) => {
    if (parentId == null) return null;
    assertValidFolderId(parentId);
    const parent = await findOwnedFolder({ folderId: parentId, clientId, trainerId });
    return parent;
};

const getDescendantFolderIds = async ({ rootFolder, trainerId, clientId, session }) => {
    const ids = [rootFolder._id];
    const seen = new Set([String(rootFolder._id)]);
    let frontier = [rootFolder._id];

    while (frontier.length) {
        const next = [];
        for (const parentIds of chunksOf(frontier, ID_BATCH_SIZE)) {
            let crossScopeQuery = ClientFolder.exists({
                parent: { $in: parentIds },
                $or: [
                    { trainer: { $ne: trainerId } },
                    { client: { $ne: clientId } },
                ],
            });
            if (session) crossScopeQuery = crossScopeQuery.session(session);
            const crossScopeChild = await crossScopeQuery;
            if (crossScopeChild) {
                throw new ApiError(409, 'Folder tree contains inconsistent ownership');
            }
            let query = ClientFolder.find({
                trainer: trainerId,
                client: clientId,
                parent: { $in: parentIds },
            }).select('_id trainer client deletionStatus');
            if (session) query = query.session(session);
            const children = await query;

            for (const child of children) {
                if (
                    String(child.trainer) !== String(trainerId) ||
                    String(child.client) !== String(clientId)
                ) {
                    throw new ApiError(409, 'Folder tree contains inconsistent ownership');
                }
                const childId = String(child._id);
                if (seen.has(childId)) {
                    throw new ApiError(409, 'Folder tree contains a cycle');
                }
                seen.add(childId);
                ids.push(child._id);
                next.push(child._id);
            }
        }
        frontier = next;
    }
    return ids;
};

const getFilesInFolders = async ({ folderIds, trainerId, clientId, session }) => {
    const files = [];
    for (const ids of chunksOf(folderIds, ID_BATCH_SIZE)) {
        let crossScopeQuery = ClientFile.exists({
            folder: { $in: ids },
            $or: [
                { trainer: { $ne: trainerId } },
                { client: { $ne: clientId } },
            ],
        });
        if (session) crossScopeQuery = crossScopeQuery.session(session);
        const crossScopeFile = await crossScopeQuery;
        if (crossScopeFile) {
            throw new ApiError(409, 'Folder contents contain inconsistent ownership');
        }
        let query = ClientFile.find({
            trainer: trainerId,
            client: clientId,
            folder: { $in: ids },
        }).select('_id trainer client folder storageKey status uploadExpiresAt');
        if (session) query = query.session(session);
        const folderFiles = await query;
        for (const file of folderFiles) {
            if (
                String(file.trainer) !== String(trainerId) ||
                String(file.client) !== String(clientId)
            ) {
                throw new ApiError(409, 'Folder contents contain inconsistent ownership');
            }
            const expectedKeyPrefix = `client-files/${trainerId}/${clientId}/`;
            if (file.storageKey != null && !file.storageKey.startsWith(expectedKeyPrefix)) {
                throw new ApiError(409, 'Folder contents contain an invalid storage key');
            }
        }
        files.push(...folderFiles);
    }
    return files;
};

const deleteR2Objects = async (files, assertCurrentAttempt = async () => {}) => {
    const keys = files.map((file) => file.storageKey);
    let confirmed = 0;
    for (const batch of chunksOf(keys, R2_BATCH_SIZE)) {
        await assertCurrentAttempt();
        let result;
        try {
            result = await r2Storage.deleteObjects({ keys: batch });
        } catch {
            result = null;
        }
        const objects = Array.isArray(result?.objects) ? result.objects : [];
        const resultsByKey = new Map();
        for (const item of objects) {
            const key = String(item?.key ?? '');
            resultsByKey.set(key, (resultsByKey.get(key) ?? 0) + 1);
        }
        const batchComplete = result?.complete === true;
        const unresolved = batch.filter((key) =>
            !batchComplete ||
            resultsByKey.get(key) !== 1 ||
            !objects.some((item) => item.key === key && item.deleted === true)
        );
        let confirmedAbsent = 0;
        for (const headBatch of chunksOf(unresolved, HEAD_CHECK_CONCURRENCY)) {
            const outcomes = await Promise.all(headBatch.map(async (key) => {
                try {
                    await r2Storage.headObject({ key });
                    return false;
                } catch (error) {
                    if (error?.statusCode === 404) return true;
                    throw new ApiError(
                        502,
                        'R2 object state could not be verified; folder metadata was preserved'
                    );
                }
            }));
            confirmedAbsent += outcomes.filter(Boolean).length;
        }
        const batchConfirmed = batch.length - unresolved.length + confirmedAbsent;
        if (batchConfirmed !== batch.length) {
            throw new ApiError(
                502,
                'R2 deletion remains incomplete; folder metadata was preserved for retry',
                [{
                    field: 'files',
                    message: `${batch.length - batchConfirmed} object deletion(s) remain unconfirmed`,
                    code: 'R2_DELETE_UNCONFIRMED',
                }]
            );
        }
        confirmed += batchConfirmed;
    }
    await assertCurrentAttempt();
    return confirmed;
};

const beginFolderDeletion = async ({ folderId, trainerId, clientId }) => {
    let folderIds = [];
    let files = [];
    let operation;
    let completedResult = null;
    await runTransaction(async (session) => {
        folderIds = [];
        files = [];
        const completed = await DeletionOperation.findOne({
            trainer: trainerId, client: clientId, scopeType: 'folder', rootFolder: folderId, state: 'completed',
        }).sort({ updatedAt: -1 }).session(session);
        if (completed) {
            const objectsDeleted = completed.objectsDeleted ?? completed.verifiedItemCount;
            completedResult = {
                operationId: completed.deletionOperationId,
                state: 'completed',
                complete: true,
                continuationRequired: false,
                processedItems: objectsDeleted,
                remainingItems: 0,
                foldersDeleted: completed.folderCount ?? 0,
                filesDeleted: completed.fileCount ?? 0,
                objectsDeleted,
            };
            return;
        }
        const rootFolder = await findOwnedFolderInSession({ folderId, clientId, trainerId, session });
        const existingId = rootFolder.deletionStatus === 'deleting' ? rootFolder.deletionAttemptId : null;
        operation = existingId
            ? await DeletionOperation.findOne({ deletionOperationId: existingId, trainer: trainerId, client: clientId, scopeType: 'folder', rootFolder: folderId, active: true }).session(session)
            : null;
        operation ??= await DeletionOperation.findOne({ trainer: trainerId, client: clientId, scopeType: 'folder', rootFolder: folderId, active: true }).session(session);
        if (rootFolder.deletionStatus === 'deleting' && existingId && operation && existingId !== operation.deletionOperationId) {
            throw new ApiError(409, 'Folder deletion is owned by another operation');
        }
        folderIds = await getDescendantFolderIds({ rootFolder, trainerId, clientId, session });
        files = await getFilesInFolders({ folderIds, trainerId, clientId, session });
        const activeFileDeletions = await findActiveDeletingFileIds({
            trainerId,
            clientId,
            fileIds: files.map((file) => file._id),
            session,
        });
        if (activeFileDeletions.length > 0) {
            throw new ApiError(
                409,
                'A file deletion in this folder is already in progress; retry after it completes'
            );
        }
        if (!operation) {
            const operationId = existingId || randomUUID();
            [operation] = await DeletionOperation.create([{
                deletionOperationId: operationId,
                trainer: trainerId,
                client: clientId,
                scopeType: 'folder',
                rootFolder: folderId,
                state: 'enumerating',
                active: true,
                startedAt: new Date(),
            }], { session });
        }
        await collectDeletionItems({ files, operation, trainerId, clientId, session });
        for (const ids of chunksOf(folderIds, ID_BATCH_SIZE)) {
            const result = await ClientFolder.updateMany({
                _id: { $in: ids }, trainer: trainerId, client: clientId,
                $or: [
                    { deletionStatus: 'active' },
                    { deletionStatus: 'deleting', deletionAttemptId: operation.deletionOperationId },
                ],
            }, {
                $set: { deletionStatus: 'deleting', deletionAttemptId: operation.deletionOperationId },
                $inc: { mutationVersion: 1 },
            }, { session });
            if (result.matchedCount !== ids.length) throw new ApiError(409, 'Folder tree changed during deletion; retry');
        }
        const attemptResult = await UploadAttempt.updateMany({
            file: { $in: files.map((file) => file._id) }, trainer: trainerId, client: clientId,
            $or: [{ deletionOperationId: null }, { deletionOperationId: operation.deletionOperationId }],
        }, { $set: { deletionOperation: operation._id, deletionOperationId: operation.deletionOperationId } }, { session });
        if (attemptResult.matchedCount !== await UploadAttempt.countDocuments({ file: { $in: files.map((file) => file._id) }, trainer: trainerId, client: clientId }).session(session)) {
            throw new ApiError(409, 'Upload attempts changed during deletion claim');
        }
    }, 'Could not durably claim the folder tree for deletion; no R2 objects were changed');
    return { folderIds, files, operation, completedResult };
};

const aggregateFolderFileStats = async ({ folders, trainerId, clientId }) => {
    if (folders.length === 0) return new Map();

    const trainerObjectId = new mongoose.Types.ObjectId(String(trainerId));
    const clientObjectId = new mongoose.Types.ObjectId(String(clientId));
    const folderIds = folders.map((folder) => folder._id);
    const deletingFileIds = await findActiveDeletingFileIds({ trainerId, clientId });
    const deletingObjectIds = deletingFileIds.map(
        (id) => new mongoose.Types.ObjectId(String(id))
    );

    const rows = await ClientFile.aggregate([
        {
            $match: {
                trainer: trainerObjectId,
                client: clientObjectId,
                folder: { $in: folderIds },
                status: 'uploaded',
                ...(deletingObjectIds.length > 0 ? { _id: { $nin: deletingObjectIds } } : {}),
            },
        },
        {
            $group: {
                _id: '$folder',
                fileCount: { $sum: 1 },
                totalSize: { $sum: '$size' },
            },
        },
    ]);

    const statsByFolder = new Map();
    for (const row of rows) {
        statsByFolder.set(String(row._id), {
            fileCount: row.fileCount ?? 0,
            totalSize: row.totalSize ?? 0,
        });
    }
    return statsByFolder;
};

const listFolders = async ({ trainerId, clientId, parentId = 'root', page = 1, limit = 50 }) => {
    await loadOwnedClient(clientId, trainerId);
    const parent = parentId === 'root' || parentId == null
        ? null
        : await resolveParent({ parentId, clientId, trainerId });
    if (parent) assertFolderActive(parent);
    const filter = {
        trainer: trainerId,
        client: clientId,
        parent: parent?._id ?? null,
        ...activeFolderFilter(),
    };
    const [folders, total] = await Promise.all([
        ClientFolder.find(filter)
            .sort({ name: 1, _id: 1 })
            .skip((page - 1) * limit)
            .limit(limit),
        ClientFolder.countDocuments(filter),
    ]);
    const statsByFolder = await aggregateFolderFileStats({ folders, trainerId, clientId });
    return {
        folders: folders.map((folder) => {
            const stats = statsByFolder.get(String(folder._id)) ?? { fileCount: 0, totalSize: 0 };
            return {
                ...folder.toJSON(),
                fileCount: stats.fileCount,
                totalSize: stats.totalSize,
            };
        }),
        pagination: {
            page,
            limit,
            total,
            pages: Math.ceil(total / limit),
        },
    };
};

const createFolder = async ({ trainerId, clientId, name, parentId = null }) => {
    await loadOwnedClient(clientId, trainerId);
    const parent = await resolveParent({ parentId, clientId, trainerId });
    if (!parent) {
        return ClientFolder.create({
            trainer: trainerId,
            client: clientId,
            name,
            parent: null,
        });
    }

    assertTransactionSupport();
    let created;
    await runTransaction(async (session) => {
            await touchFolderForMutation({
                folderId: parent._id,
                trainerId,
                clientId,
                session,
            });
            [created] = await ClientFolder.create([{
                trainer: trainerId,
                client: clientId,
                name,
                parent: parent._id,
            }], { session });
        },
        'Could not create a nested folder; reload and retry'
    );
    return created;
};

const updateFolder = async ({ trainerId, clientId, folderId, name, parentId }) => {
    await loadOwnedClient(clientId, trainerId);
    assertValidFolderId(folderId);
    assertTransactionSupport();
    let updated;
    await runTransaction(async (session) => {
            const folder = await findOwnedFolderInSession({
                folderId,
                clientId,
                trainerId,
                session,
            });
            assertFolderActive(folder);
            let destination = null;
            let moveRequested = false;

            if (parentId !== undefined) {
                destination = await resolveParent({ parentId, clientId, trainerId });
                moveRequested = String(destination?._id ?? '') !== String(folder.parent ?? '');
                if (destination) {
                    const destinationInSession = await findOwnedFolderInSession({
                        folderId: destination._id,
                        clientId,
                        trainerId,
                        session,
                    });
                    assertFolderActive(destinationInSession);
                    destination = destinationInSession;

                    if (moveRequested) {
                        let cursor = destination;
                        const seen = new Set();
                        while (cursor) {
                            const cursorId = String(cursor._id);
                            if (cursorId === String(folder._id)) {
                                throw new ApiError(400, 'A folder cannot be moved into itself or a descendant');
                            }
                            if (seen.has(cursorId)) {
                                throw new ApiError(409, 'Folder tree contains a cycle');
                            }
                            seen.add(cursorId);
                            if (!cursor.parent) break;
                            cursor = await findOwnedFolderInSession({
                                folderId: cursor.parent,
                                clientId,
                                trainerId,
                                session,
                            });
                            assertFolderActive(cursor);
                        }
                    }
                }
            }

            // This conditional write conflicts with subtree deletion claims and
            // rejects stale mutations after a claim has committed.
            await touchFolderForMutation({
                folderId: folder._id,
                trainerId,
                clientId,
                session,
            });
            if (moveRequested && destination) {
                await touchFolderForMutation({
                    folderId: destination._id,
                    trainerId,
                    clientId,
                    session,
                });
            }

            const set = {};
            if (name !== undefined) set.name = name;
            if (moveRequested) set.parent = destination?._id ?? null;
            updated = await ClientFolder.findOneAndUpdate(
                {
                    _id: folder._id,
                    trainer: trainerId,
                    client: clientId,
                    ...activeFolderFilter(),
                },
                { $set: set },
                { returnDocument: 'after', runValidators: true, session }
            );
        },
        'Could not update the folder; reload and retry'
    );
    return updated;
};

const finalizeFolderDeletion = async ({ operation, leaseToken, folderIds, files, trainerId, clientId }) => {
    let deletedFileCount = 0;
    let deletedFolderCount = 0;
    await runTransaction(async (session) => {
        const currentOperation = await DeletionOperation.findOne({
            _id: operation._id, trainer: trainerId, client: clientId, active: true,
            leaseToken, leaseUntil: { $gt: new Date() },
        }).select('+leaseToken').session(session);
        if (!currentOperation) throw new ApiError(409, 'Deletion operation lease is no longer current');
        const currentRoot = await ClientFolder.findOne({
            _id: operation.rootFolder, trainer: trainerId, client: clientId,
            deletionStatus: 'deleting', deletionAttemptId: operation.deletionOperationId,
        }).select('+deletionAttemptId').session(session);
        if (!currentRoot) throw new ApiError(409, 'Folder deletion claim changed; retry');
        const currentFolderIds = await getDescendantFolderIds({ rootFolder: currentRoot, trainerId, clientId, session });
        if (currentFolderIds.length !== folderIds.length || currentFolderIds.some((id) => !folderIds.some((oldId) => String(oldId) === String(id)))) {
            throw new ApiError(409, 'Folder subtree changed during deletion; metadata was retained');
        }
        const currentFiles = await getFilesInFolders({ folderIds: currentFolderIds, trainerId, clientId, session });
        const currentFileIds = new Set(currentFiles.map((file) => String(file._id)));
        if (currentFileIds.size !== files.length || files.some((file) => !currentFileIds.has(String(file._id)))) {
            throw new ApiError(409, 'Folder files changed during deletion; metadata was retained');
        }
        const allItems = await DeletionOperationItem.find({
            deletionOperation: operation._id, trainer: trainerId, client: clientId,
        }).session(session);
        if (allItems.some((item) => !['verified', 'legacy_deleted'].includes(item.state))) {
            throw new ApiError(409, 'Some permanent destinations remain unresolved');
        }
        const itemKeys = new Set(allItems.map((item) => item.destinationKey));
        const promotions = await PromotionOperation.find({ file: { $in: [...currentFileIds] }, trainer: trainerId, client: clientId }).session(session);
        for (const promotion of promotions) {
            if (!itemKeys.has(promotion.destinationKey)) throw new ApiError(409, 'A promotion destination was omitted from deletion fencing');
            if (promotion.state !== 'destination_fenced') {
                promotion.transitionTo('destination_fenced');
                promotion.active = false;
                promotion.leaseToken = null;
                promotion.leaseUntil = null;
                await promotion.save({ session });
            }
        }
        const attemptCount = await UploadAttempt.countDocuments({ file: { $in: [...currentFileIds] }, trainer: trainerId, client: clientId, deletionOperationId: operation.deletionOperationId }).session(session);
        const totalAttempts = await UploadAttempt.countDocuments({ file: { $in: [...currentFileIds] }, trainer: trainerId, client: clientId }).session(session);
        if (attemptCount !== totalAttempts) throw new ApiError(409, 'An upload attempt was not durably associated with this deletion');
        if (currentOperation.state === 'fencing' || currentOperation.state === 'outcome_unknown') currentOperation.transitionTo('metadata_pending');
        else if (currentOperation.state !== 'metadata_pending') throw new ApiError(409, 'Deletion operation is not ready to remove metadata');
        currentOperation.verifiedItemCount = allItems.length;
        currentOperation.folderCount = currentFolderIds.length;
        currentOperation.fileCount = currentFileIds.size;
        currentOperation.objectsDeleted = allItems.length;
        await currentOperation.save({ session });
        for (const ids of chunksOf([...currentFileIds], ID_BATCH_SIZE)) {
            const result = await ClientFile.deleteMany({ _id: { $in: ids }, trainer: trainerId, client: clientId }, { session });
            deletedFileCount += result.deletedCount;
        }
        if (deletedFileCount !== currentFileIds.size) throw new ApiError(409, 'Folder files changed during deletion; retry');
        for (const ids of chunksOf(currentFolderIds, ID_BATCH_SIZE)) {
            const result = await ClientFolder.deleteMany({ _id: { $in: ids }, trainer: trainerId, client: clientId, deletionStatus: 'deleting', deletionAttemptId: operation.deletionOperationId }, { session });
            deletedFolderCount += result.deletedCount;
        }
        if (deletedFolderCount !== currentFolderIds.length) throw new ApiError(409, 'Folder tree changed during deletion; retry');
        currentOperation.transitionTo('completed');
        currentOperation.active = false;
        currentOperation.completedAt = new Date();
        currentOperation.leaseToken = null;
        currentOperation.leaseUntil = null;
        await currentOperation.save({ session });
    }, 'Folder metadata could not be removed after destination fencing; retry deletion');
    return { foldersDeleted: deletedFolderCount, filesDeleted: deletedFileCount };
};

const deleteFolder = async ({ trainerId, clientId, folderId }) => {
    await loadOwnedClient(clientId, trainerId);
    assertValidFolderId(folderId);
    assertTransactionSupport();
    const { folderIds, files, operation, completedResult } = await beginFolderDeletion({ folderId, trainerId, clientId });
    if (completedResult) return completedResult;
    const items = await DeletionOperationItem.find({ deletionOperation: operation._id, trainer: trainerId, client: clientId });
    await legacyUploadHold({ files, items });
    const leaseToken = await acquireDeletionLease({ operation, trainerId, clientId });
    try {
        const processedItems = await processDeletionItems({
            operation, leaseToken, trainerId, clientId,
            limit: config.clientFiles.deletionBatchSize,
        });
        const remainingItems = await DeletionOperationItem.countDocuments({
            deletionOperation: operation._id,
            trainer: trainerId,
            client: clientId,
            state: { $nin: ['verified', 'legacy_deleted'] },
        });
        const completedItems = operation.itemCount - remainingItems;
        if (remainingItems > 0) {
            await releaseDeletionLeaseForContinuation({ operation, leaseToken, trainerId, clientId });
            return {
                operationId: operation.deletionOperationId,
                state: 'fencing',
                complete: false,
                continuationRequired: true,
                processedItems,
                remainingItems,
                foldersDeleted: 0,
                filesDeleted: 0,
                objectsDeleted: completedItems,
            };
        }
        const deleted = await finalizeFolderDeletion({ operation, leaseToken, folderIds, files, trainerId, clientId });
        return {
            ...deleted,
            operationId: operation.deletionOperationId,
            state: 'completed',
            complete: true,
            continuationRequired: false,
            processedItems,
            remainingItems: 0,
            objectsDeleted: items.length,
        };
    } catch (error) {
        await markDeletionRetryable({ operationId: operation._id, leaseToken, trainerId, clientId, category: 'DELETION_OPERATION_UNRESOLVED' });
        throw error;
    }
};

export const __testables = {
    getDescendantFolderIds,
    getFilesInFolders,
    deleteR2Objects,
    assertTransactionSupport,
};

export {
    assertTransactionSupport as assertClientFilesTransactionSupport,
    runTransaction as runClientFilesTransaction,
    touchFolderForMutation as touchClientFolderForMutation,
};

export default { listFolders, createFolder, updateFolder, deleteFolder };
