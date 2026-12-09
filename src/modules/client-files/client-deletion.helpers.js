import mongoose from 'mongoose';
import { randomUUID } from 'node:crypto';
import ClientFolder from './client-folder.model.js';
import UploadAttempt from './upload-attempt.model.js';
import PromotionOperation from './promotion-operation.model.js';
import DeletionOperation from './deletion-operation.model.js';
import DeletionOperationItem from './deletion-operation-item.model.js';
import LegacyUpload from './legacy-upload.model.js';
import r2Storage from '../../integrations/cloudflare-r2/r2.storage.js';
import { ApiError } from '../../utils/ApiError.js';

export const ID_BATCH_SIZE = 500;
export const R2_BATCH_SIZE = 1000;
export const HEAD_CHECK_CONCURRENCY = 20;
// Allow requests already accepted by R2 before URL expiry to settle before deletion.
export const UPLOAD_SETTLE_GRACE_MS = 5 * 60 * 1000;
export const NEW_PROMOTION_KEY =
    /^client-files\/([a-f0-9]{24})\/([a-f0-9]{24})\/([a-f0-9]{24})\/([0-9a-f-]{36})$/i;

export const activeFolderFilter = () => ({
    $or: [
        { deletionStatus: 'active' },
        { deletionStatus: { $exists: false } },
    ],
});

export const chunksOf = (items, size) => {
    const chunks = [];
    for (let index = 0; index < items.length; index += size) {
        chunks.push(items.slice(index, size + index));
    }
    return chunks;
};

export const assertTransactionSupport = () => {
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

export const runTransaction = async (callback, failureMessage) => {
    let session;
    try {
        session = await mongoose.startSession();
        await session.withTransaction(callback);
    } catch (error) {
        if (error instanceof ApiError) throw error;
        const mapped = new ApiError(503, failureMessage);
        if (error?.code != null) {
            mapped.causeCode = error.code;
        }
        throw mapped;
    } finally {
        if (session) await session.endSession().catch(() => {});
    }
};

export const touchFolderForMutation = async ({ folderId, trainerId, clientId, session }) => {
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

export const assertParentFolderHierarchyActive = async ({
    folderId,
    trainerId,
    clientId,
    session,
    missingStatus = 409,
    missingMessage = 'File parent folder is missing or inconsistent',
}) => {
    if (folderId == null) return null;

    let cursorId = folderId;
    const seen = new Set();
    let directFolder = null;

    while (cursorId) {
        const key = String(cursorId);
        if (seen.has(key)) {
            throw new ApiError(409, 'Folder tree contains a cycle');
        }
        seen.add(key);

        const folder = await ClientFolder.findOne({
            _id: cursorId,
            trainer: trainerId,
            client: clientId,
        }).session(session);

        if (!folder) {
            throw new ApiError(
                directFolder ? 409 : missingStatus,
                directFolder ? 'File parent folder is missing or inconsistent' : missingMessage
            );
        }
        if (folder.deletionStatus === 'deleting') {
            throw new ApiError(409, 'Folder is being deleted; retry after deletion completes');
        }
        if (!directFolder) {
            directFolder = folder;
        }
        cursorId = folder.parent ?? null;
    }

    await touchFolderForMutation({
        folderId: directFolder._id,
        trainerId,
        clientId,
        session,
    });

    return directFolder;
};

export const hasActiveFileDeletion = async ({
    trainerId,
    clientId,
    fileId,
    session,
}) => {
    let query = DeletionOperation.exists({
        trainer: trainerId,
        client: clientId,
        scopeType: 'file',
        rootFile: fileId,
        active: true,
    });
    if (session) query = query.session(session);
    return Boolean(await query);
};

export const findActiveDeletingFileIds = async ({
    trainerId,
    clientId,
    fileIds,
    session,
} = {}) => {
    if (Array.isArray(fileIds)) {
        if (fileIds.length === 0) return [];
        const deletingIds = [];
        for (const batch of chunksOf(fileIds, ID_BATCH_SIZE)) {
            let query = DeletionOperation.find({
                trainer: trainerId,
                client: clientId,
                scopeType: 'file',
                rootFile: { $in: batch },
                active: true,
            }).select('rootFile');
            if (session) query = query.session(session);
            const ops = await query.lean();
            for (const op of ops) {
                if (op?.rootFile) deletingIds.push(op.rootFile);
            }
        }
        return deletingIds;
    }

    let query = DeletionOperation.find({
        trainer: trainerId,
        client: clientId,
        scopeType: 'file',
        active: true,
        rootFile: { $ne: null },
    }).select('rootFile');
    if (session) query = query.session(session);
    const ops = await query.lean();
    return ops.map((op) => op.rootFile).filter(Boolean);
};

export const collectDeletionItems = async ({ files, operation, trainerId, clientId, session }) => {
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

export const assertDeletionLease = async ({ operationId, leaseToken, trainerId, clientId }) => {
    const current = await DeletionOperation.findOne({
        _id: operationId, trainer: trainerId, client: clientId, active: true,
        leaseToken, leaseUntil: { $gt: new Date() },
    }).select('+leaseToken');
    if (!current) throw new ApiError(409, 'Deletion operation lease is no longer current; retry deletion');
    return current;
};

export const acquireDeletionLease = async ({ operation, trainerId, clientId }) => {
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

export const markDeletionRetryable = async ({ operationId, leaseToken, trainerId, clientId, category }) => {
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

export const tombstoneMatches = (actual, item) =>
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

export const processDeletionItems = async ({ operation, leaseToken, trainerId, clientId, limit }) => {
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
        catch { actual = null; }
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

export const legacyUploadHold = async ({ files, items }) => {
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

export const releaseDeletionLeaseForContinuation = async ({ operation, leaseToken, trainerId, clientId }) => {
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
