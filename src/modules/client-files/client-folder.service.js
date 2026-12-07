import mongoose from 'mongoose';
import { randomUUID } from 'node:crypto';
import ClientFile from './client-file.model.js';
import ClientFolder from './client-folder.model.js';
import UploadAttempt from './upload-attempt.model.js';
import PromotionOperation from './promotion-operation.model.js';
import DeletionOperation from './deletion-operation.model.js';
import DeletionOperationItem from './deletion-operation-item.model.js';
import LegacyUpload from './legacy-upload.model.js';
import config from '../../config/index.js';
import r2Storage from '../../integrations/cloudflare-r2/r2.storage.js';
import { ApiError } from '../../utils/ApiError.js';
import {
    isValidClientObjectId,
    loadClientForCoachMutation,
} from '../clients/client.access.js';

const ID_BATCH_SIZE = 500;
const R2_BATCH_SIZE = 1000;
const HEAD_CHECK_CONCURRENCY = 20;
// Allow requests already accepted by R2 before URL expiry to settle before deletion.
const UPLOAD_SETTLE_GRACE_MS = 5 * 60 * 1000;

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

const activeFolderFilter = () => ({
    $or: [
        { deletionStatus: 'active' },
        { deletionStatus: { $exists: false } },
    ],
});

const touchFolderForMutation = async ({ folderId, trainerId, clientId, session }) => {
    const result = await ClientFolder.updateOne(
        {
            _id: folderId,
            trainer: trainerId,
            client: clientId,
            ...activeFolderFilter(),
        },
        { $inc: { mutationVersion: 1 } },
        { session }
    );
    if (result.matchedCount !== 1) {
        throw new ApiError(409, 'Folder is being deleted or changed; reload and retry');
    }
};

const chunksOf = (items, size) => {
    const chunks = [];
    for (let index = 0; index < items.length; index += size) {
        chunks.push(items.slice(index, index + size));
    }
    return chunks;
};

const assertTransactionSupport = () => {
    let topologyType;
    try {
        topologyType = mongoose.connection.getClient()?.topology?.description?.type;
    } catch {
        topologyType = null;
    }
    if (!['ReplicaSetWithPrimary', 'Sharded'].includes(topologyType)) {
        throw new ApiError(
            503,
            'Folder mutations and deletion require a transaction-capable MongoDB topology'
        );
    }
};

const runTransaction = async (callback, failureMessage) => {
    let session;
    try {
        session = await mongoose.startSession();
        await session.withTransaction(callback);
    } catch (error) {
        if (error instanceof ApiError) throw error;
        throw new ApiError(503, failureMessage);
    } finally {
        if (session) await session.endSession().catch(() => {});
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

const NEW_PROMOTION_KEY = /^client-files\/([a-f0-9]{24})\/([a-f0-9]{24})\/([a-f0-9]{24})\/([0-9a-f-]{36})$/i;

const collectDeletionItems = async ({ files, operation, trainerId, clientId, session }) => {
    const fileIds = files.map((file) => file._id);
    const promotions = [];
    for (const ids of chunksOf(fileIds, ID_BATCH_SIZE)) {
        const crossScope = await PromotionOperation.exists({
            file: { $in: ids },
            $or: [{ trainer: { $ne: trainerId } }, { client: { $ne: clientId } }],
        }).session(session);
        if (crossScope) throw new ApiError(409, 'Promotion history contains inconsistent ownership');
        promotions.push(...await PromotionOperation.find({
            file: { $in: ids }, trainer: trainerId, client: clientId,
        }).session(session));
    }
    const byKey = new Map();
    for (const promotion of promotions) {
        const previous = byKey.get(promotion.destinationKey);
        if (previous && previous.promotionOperationId !== promotion.promotionOperationId) {
            throw new ApiError(409, 'Multiple promotion records claim the same permanent destination');
        }
        byKey.set(promotion.destinationKey, {
            kind: 'promotion',
            file: promotion.file,
            promotionOperation: promotion._id,
            promotionOperationId: promotion.promotionOperationId,
            destinationKey: promotion.destinationKey,
            expectedUploadAttemptId: promotion.uploadAttemptId,
        });
    }
    const attemptIdsByFile = new Map();
    for (const ids of chunksOf(fileIds, ID_BATCH_SIZE)) {
        const attempts = await UploadAttempt.find({ file: { $in: ids }, trainer: trainerId, client: clientId })
            .select('file uploadAttemptId').session(session);
        for (const attempt of attempts) {
            const key = String(attempt.file);
            if (!attemptIdsByFile.has(key)) attemptIdsByFile.set(key, []);
            attemptIdsByFile.get(key).push(attempt.uploadAttemptId);
        }
    }
    for (const file of files) {
        if (!file.storageKey) continue;
        const previous = byKey.get(file.storageKey);
        if (previous) {
            if (String(previous.file) !== String(file._id)) {
                throw new ApiError(409, 'Multiple files claim the same permanent destination');
            }
            continue;
        }
        const match = NEW_PROMOTION_KEY.exec(file.storageKey);
        if (match) {
            if (match[1].toLowerCase() !== String(trainerId).toLowerCase() ||
                match[2].toLowerCase() !== String(clientId).toLowerCase() ||
                match[3].toLowerCase() !== String(file._id).toLowerCase()) {
                throw new ApiError(409, 'A permanent promotion key could not be classified safely');
            }
            const attemptIds = attemptIdsByFile.get(String(file._id)) ?? [];
            byKey.set(file.storageKey, {
                kind: 'promotion', file: file._id, promotionOperation: null,
                promotionOperationId: match[4], destinationKey: file.storageKey,
                expectedUploadAttemptId: attemptIds.length === 1 ? attemptIds[0] : null,
            });
            continue;
        }
        if (!file.storageKey.startsWith(`client-files/${trainerId}/${clientId}/`)) {
            throw new ApiError(409, 'File contains a storage key outside its owner scope');
        }
        const ledger = await LegacyUpload.findOne({
            storageKey: file.storageKey, trainerId, clientId, sourceFileId: file._id,
        }).session(session);
        if (!ledger || ledger.recordState !== 'captured') {
            throw new ApiError(409, 'Legacy file key is not durably classified; deletion metadata was retained');
        }
        byKey.set(file.storageKey, {
            kind: 'legacy', file: file._id, legacyUpload: ledger._id,
            legacyUploadId: ledger.legacyUploadId, destinationKey: file.storageKey,
        });
    }
    const items = [...byKey.values()];
    const existingItems = await DeletionOperationItem.find({ deletionOperation: operation._id }).session(session);
    const existingByKey = new Map(existingItems.map((item) => [item.destinationKey, item]));
    for (const item of existingItems) {
        const expected = byKey.get(item.destinationKey);
        if (!expected || item.kind !== expected.kind || String(item.file) !== String(expected.file) ||
            (expected.kind === 'promotion' && item.promotionOperationId !== expected.promotionOperationId) ||
            (expected.kind === 'legacy' && item.legacyUploadId !== expected.legacyUploadId)) {
            throw new ApiError(409, 'Existing deletion item conflicts with the current durable object history');
        }
    }
    const missingItems = items.filter((item) => !existingByKey.has(item.destinationKey));
    for (const batch of chunksOf(missingItems, ID_BATCH_SIZE)) {
        await DeletionOperationItem.create(batch.map((item) => ({
            kind: item.kind,
            deletionOperation: operation._id,
            deletionOperationId: operation.deletionOperationId,
            trainer: trainerId,
            client: clientId,
            file: item.file,
            promotionOperation: item.promotionOperation,
            promotionOperationId: item.promotionOperationId,
            legacyUpload: item.legacyUpload,
            legacyUploadId: item.legacyUploadId,
            destinationKey: item.destinationKey,
            expectedUploadAttemptId: item.expectedUploadAttemptId,
            ...(item.kind === 'promotion' ? { tombstoneMetadata: {
                objectType: 'deletion-tombstone',
                deletionOperationId: operation.deletionOperationId,
                promotionOperationId: item.promotionOperationId,
                uploadAttemptId: item.expectedUploadAttemptId,
            } } : {}),
            state: 'pending',
        })), { session, ordered: true });
    }
    operation.itemCount = items.length;
    await operation.save({ session });
    return items.length;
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
    return {
        folders,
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

const assertDeletionLease = async ({ operationId, leaseToken, trainerId, clientId }) => {
    const current = await DeletionOperation.findOne({
        _id: operationId, trainer: trainerId, client: clientId, active: true,
        leaseToken, leaseUntil: { $gt: new Date() },
    }).select('+leaseToken');
    if (!current) throw new ApiError(409, 'Deletion operation lease is no longer current; retry deletion');
    return current;
};

const acquireDeletionLease = async ({ operation, trainerId, clientId }) => {
    const leaseToken = randomUUID();
    await runTransaction(async (session) => {
        const current = await DeletionOperation.findOne({
            _id: operation._id, trainer: trainerId, client: clientId, active: true,
        }).select('+leaseToken').session(session);
        if (!current) throw new ApiError(409, 'Deletion operation is no longer active');
        if (current.leaseUntil && current.leaseUntil > new Date()) {
            throw new ApiError(409, 'Deletion is already in progress; retry shortly');
        }
        if (['claimed', 'enumerating', 'outcome_unknown', 'failed'].includes(current.state)) {
            current.transitionTo('fencing');
        }
        current.leaseToken = leaseToken;
        current.leaseUntil = new Date(Date.now() + 60_000);
        current.version += 1;
        await current.save({ session });
    }, 'Could not claim the deletion operation; retry shortly');
    return leaseToken;
};

const markDeletionRetryable = async ({ operationId, leaseToken, trainerId, clientId, category }) => {
    try {
        await runTransaction(async (session) => {
            const current = await DeletionOperation.findOne({
                _id: operationId, trainer: trainerId, client: clientId, active: true, leaseToken,
            }).select('+leaseToken').session(session);
            if (!current) return;
            if (current.state === 'fencing') current.transitionTo('outcome_unknown');
            current.failureCategory = category;
            current.leaseToken = null;
            current.leaseUntil = null;
            current.version += 1;
            await current.save({ session });
        }, 'Could not persist deletion retry state');
    } catch { /* The operation retains its prior durable state and its lease expires safely. */ }
};

const tombstoneMatches = (actual, item) =>
    actual?.key === item.destinationKey && actual.contentLength === 0 &&
    actual.metadata?.['object-type'] === 'deletion-tombstone' &&
    actual.metadata?.['deletion-operation-id'] === item.deletionOperationId &&
    actual.metadata?.['promotion-operation-id'] === item.promotionOperationId &&
    (item.expectedUploadAttemptId == null || actual.metadata?.['upload-attempt-id'] === item.expectedUploadAttemptId);

const markDeletionItemComplete = async ({ item, operation, leaseToken, trainerId, clientId, state, metadata }) => {
    await runTransaction(async (session) => {
        const currentOperation = await DeletionOperation.findOne({
            _id: operation._id, trainer: trainerId, client: clientId, active: true,
            leaseToken, leaseUntil: { $gt: new Date() },
        }).select('+leaseToken').session(session);
        if (!currentOperation) throw new ApiError(409, 'Deletion operation lease is no longer current');
        const currentItem = await DeletionOperationItem.findOne({
            _id: item._id, deletionOperation: operation._id, trainer: trainerId, client: clientId,
        }).session(session);
        if (!currentItem) throw new ApiError(409, 'Deletion item is missing');
        if (currentItem.state !== state) currentItem.transitionTo(state);
        currentItem.verifiedMetadata = metadata;
        currentItem.verifiedAt = new Date();
        currentItem.failureCategory = null;
        await currentItem.save({ session });
        currentOperation.verifiedItemCount = await DeletionOperationItem.countDocuments({
            deletionOperation: operation._id, state: { $in: ['verified', 'legacy_deleted'] },
        }).session(session);
        await currentOperation.save({ session });
    }, 'Deletion item was verified but its durable result could not be recorded; retry deletion');
};

const markItemOutcomeUnknown = async ({ itemId, operationId, leaseToken, trainerId, clientId, category }) => {
    await runTransaction(async (session) => {
        const operation = await DeletionOperation.findOne({ _id: operationId, trainer: trainerId, client: clientId, active: true, leaseToken, leaseUntil: { $gt: new Date() } }).select('+leaseToken').session(session);
        if (!operation) throw new ApiError(409, 'Deletion operation lease is no longer current');
        const item = await DeletionOperationItem.findOne({
            _id: itemId, deletionOperation: operationId, trainer: trainerId, client: clientId,
        }).session(session);
        if (item && item.state !== 'verified' && item.state !== 'outcome_unknown') {
            item.transitionTo('outcome_unknown');
            item.failureCategory = category;
            await item.save({ session });
        }
        if (operation.state === 'fencing') operation.transitionTo('outcome_unknown');
        operation.failureCategory = category;
        operation.leaseToken = null;
        operation.leaseUntil = null;
        operation.version += 1;
        await operation.save({ session });
    }, 'Could not persist deletion recovery state');
};

const processDeletionItems = async ({ operation, leaseToken, trainerId, clientId, limit }) => {
    const items = await DeletionOperationItem.find({
        deletionOperation: operation._id,
        trainer: trainerId,
        client: clientId,
        state: { $nin: ['verified', 'legacy_deleted'] },
    }).sort({ _id: 1 }).limit(limit);
    let processed = 0;
    for (const item of items) {
        await assertDeletionLease({ operationId: operation._id, leaseToken, trainerId, clientId });
        if (item.kind === 'legacy') {
            await runTransaction(async (session) => {
                const currentOperation = await DeletionOperation.findOne({
                    _id: operation._id, active: true, leaseToken, leaseUntil: { $gt: new Date() },
                }).select('+leaseToken').session(session);
                if (!currentOperation) throw new ApiError(409, 'Deletion operation lease is no longer current');
                const currentItem = await DeletionOperationItem.findOne({
                    _id: item._id, deletionOperation: operation._id, trainer: trainerId, client: clientId,
                }).session(session);
                if (!currentItem) throw new ApiError(409, 'Deletion item is missing');
                if (currentItem.state !== 'legacy_deleting') currentItem.transitionTo('legacy_deleting');
                currentItem.attemptCount += 1;
                currentItem.lastAttemptAt = new Date();
                currentItem.failureCategory = null;
                await currentItem.save({ session });
            }, 'Could not record legacy object deletion attempt');
            let deleteError = null;
            try { await r2Storage.deleteObjects({ keys: [item.destinationKey] }); }
            catch (error) { deleteError = error; }
            let absent = false;
            try { await r2Storage.headObject({ key: item.destinationKey }); }
            catch (error) {
                if (error?.statusCode === 404) absent = true;
            }
            if (!absent) {
                await markItemOutcomeUnknown({
                    itemId: item._id, operationId: operation._id, leaseToken,
                    trainerId, clientId,
                    category: deleteError ? 'LEGACY_DELETE_OR_VERIFY_UNKNOWN' : 'LEGACY_OBJECT_REMAINS',
                });
                throw new ApiError(503, 'A legacy object could not be conclusively deleted; metadata was preserved for retry');
            }
            await markDeletionItemComplete({
                item, operation, leaseToken, trainerId, clientId,
                state: 'legacy_deleted',
                metadata: { objectType: 'legacy-object-absent', contentLength: 0 },
            });
            processed += 1;
            continue;
        }
        await runTransaction(async (session) => {
            const currentOperation = await DeletionOperation.findOne({ _id: operation._id, active: true, leaseToken, leaseUntil: { $gt: new Date() } }).select('+leaseToken').session(session);
            if (!currentOperation) throw new ApiError(409, 'Deletion operation lease is no longer current');
            const currentItem = await DeletionOperationItem.findOne({
                _id: item._id, deletionOperation: operation._id, trainer: trainerId, client: clientId,
            }).session(session);
            if (!currentItem) throw new ApiError(409, 'Deletion item is missing');
            if (currentItem.state !== 'writing_tombstone') currentItem.transitionTo('writing_tombstone');
            currentItem.attemptCount += 1;
            currentItem.lastAttemptAt = new Date();
            currentItem.failureCategory = null;
            await currentItem.save({ session });
        }, 'Could not record tombstone attempt');

        let writeError = null;
        try {
            await r2Storage.putDeletionTombstone({
                key: item.destinationKey,
                deletionOperationId: item.deletionOperationId,
                promotionOperationId: item.promotionOperationId,
                uploadAttemptId: item.expectedUploadAttemptId,
            });
        } catch (error) { writeError = error; }
        let actual;
        try { actual = await r2Storage.headObject({ key: item.destinationKey }); }
        catch (error) { actual = null; }
        if (!tombstoneMatches(actual, item)) {
            await markItemOutcomeUnknown({
                itemId: item._id, operationId: operation._id, leaseToken,
                trainerId, clientId,
                category: writeError ? 'TOMBSTONE_WRITE_OR_VERIFY_UNKNOWN' : 'TOMBSTONE_METADATA_MISMATCH',
            });
            throw new ApiError(503, 'A permanent destination could not be conclusively fenced; metadata was preserved for retry');
        }
        await markDeletionItemComplete({
            item, operation, leaseToken, trainerId, clientId, state: 'verified',
            metadata: {
                objectType: actual.metadata['object-type'],
                deletionOperationId: actual.metadata['deletion-operation-id'],
                promotionOperationId: actual.metadata['promotion-operation-id'],
                uploadAttemptId: actual.metadata['upload-attempt-id'] ?? null,
                contentLength: actual.contentLength,
            },
        });
        processed += 1;
    }
    return processed;
};

const legacyUploadHold = async ({ files, items }) => {
    const legacyItems = items.filter((item) => item.kind === 'legacy');
    const filesById = new Map(files.map((file) => [String(file._id), file]));
    let holdUntil = 0;
    for (const item of legacyItems) {
        const file = filesById.get(String(item.file));
        const ledger = await LegacyUpload.findOne({ _id: item.legacyUpload, legacyUploadId: item.legacyUploadId, storageKey: item.destinationKey });
        if (!ledger || ledger.recordState !== 'captured' ||
            !file || file.storageKey !== item.destinationKey ||
            String(ledger.trainerId) !== String(file.trainer) ||
            String(ledger.clientId) !== String(file.client) ||
            String(ledger.sourceFileId) !== String(file._id)) {
            throw new ApiError(409, 'Legacy file key is not durably classified; deletion metadata was retained');
        }
        const expiries = [file.uploadExpiresAt, ledger.expiryKnown ? ledger.expiresAt : null].filter(Boolean);
        const expiry = expiries.length ? new Date(Math.max(...expiries.map((value) => value.getTime()))) : null;
        // Preserve the legacy path's prior behavior when expiry is unknown; this is not a write fence.
        if (expiry) holdUntil = Math.max(holdUntil, expiry.getTime() + UPLOAD_SETTLE_GRACE_MS);
    }
    if (holdUntil > Date.now()) {
        throw new ApiError(409, 'Legacy upload URLs are within their expiry settling period; retry deletion later', [{
            field: 'uploads', message: `Retry after ${Math.ceil((holdUntil - Date.now()) / 1000)} seconds`, code: 'UPLOAD_URLS_ACTIVE',
        }]);
    }
    return legacyItems;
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

const releaseDeletionLeaseForContinuation = async ({ operation, leaseToken, trainerId, clientId }) => {
    await runTransaction(async (session) => {
        const current = await DeletionOperation.findOne({
            _id: operation._id, trainer: trainerId, client: clientId, active: true,
            leaseToken, leaseUntil: { $gt: new Date() }, state: 'fencing',
        }).select('+leaseToken').session(session);
        if (!current) throw new ApiError(409, 'Deletion operation lease is no longer current; retry deletion');
        current.leaseToken = null;
        current.leaseUntil = null;
        current.version += 1;
        await current.save({ session });
    }, 'Could not save deletion progress; retry deletion');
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
