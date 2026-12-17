import { randomUUID } from 'node:crypto';
import mongoose from 'mongoose';
import config from '../../config/index.js';
import ClientFile from './client-file.model.js';
import ClientFolder from './client-folder.model.js';
import User from '../users/user.model.js';
import LegacyUpload from './legacy-upload.model.js';
import LegacyUploadBackfillRun from './legacy-upload-backfill-run.model.js';
import LegacyUploadBackfillFinding from './legacy-upload-backfill-finding.model.js';
import {
    LEGACY_UPLOAD_BACKFILL_JOB_KEY,
    LEGACY_UPLOAD_BACKFILL_PAGE_SIZE,
    LEGACY_UPLOAD_FINDING_SCHEMA_VERSION,
} from './client-files-legacy.constants.js';
import {
    createLegacyFindingId,
    createLegacyUploadId,
    fingerprintFindingVariant,
    getBucketIdentity,
    isValidScalarObjectId,
    validateExactLegacyStorageKey,
} from './legacy-upload.identity.js';
import { assertClientFilesTransactionSupport, runClientFilesTransaction } from './client-folder.service.js';

const LEASE_MS = 2 * 60 * 1000;
const bucketIdentity = () => getBucketIdentity(config.r2);
const transactionFailure = 'Legacy upload backfill transaction failed; checkpoint was not advanced';

const sourceVariant = (row) => ({
    sourceFileId: String(row._id),
    trainerId: row.trainer == null ? null : String(row.trainer),
    clientId: row.client == null ? null : String(row.client),
    folder: Object.hasOwn(row, 'folder') ? (row.folder == null ? null : String(row.folder)) : '__MISSING__',
    storageKey: row.storageKey ?? null,
    status: row.status ?? null,
    uploadExpiresAt: row.uploadExpiresAt?.toISOString?.() ?? null,
    createdAt: row.createdAt?.toISOString?.() ?? null,
    updatedAt: row.updatedAt?.toISOString?.() ?? null,
});

const recordFinding = async ({ session, run, row, findingCode, values, legacyUploadId = null, rawStorageKey }) => {
    const now = new Date();
    const sourceFileId = row?._id;
    if (!sourceFileId) throw new Error('Source row has no identifier; cannot persist a source finding');
    const findingId = createLegacyFindingId({ bucketIdentity: bucketIdentity(), sourceFileId, findingCode });
    const variant = values ?? sourceVariant(row);
    const fingerprint = fingerprintFindingVariant(variant);
    let finding = await LegacyUploadBackfillFinding.findOne({ findingId }).session(session);
    if (!finding) {
        finding = new LegacyUploadBackfillFinding({
            findingId,
            bucketIdentity: bucketIdentity(),
            schemaVersion: LEGACY_UPLOAD_FINDING_SCHEMA_VERSION,
            sourceFileId,
            legacyUploadId,
            findingCode,
            state: 'unresolved',
            firstRunId: run.runId,
            lastRunId: run.runId,
            firstSeenAt: now,
            lastSeenAt: now,
            variants: [{ fingerprint, values: variant, firstSeenAt: now, lastSeenAt: now, firstRunId: run.runId, lastRunId: run.runId, occurrenceCount: 1 }],
            rawStorageKey,
        });
        await finding.save({ session });
        return { inserted: true };
    }

    finding.lastRunId = run.runId;
    finding.lastSeenAt = now;
    finding.state = 'unresolved';
    if (legacyUploadId) finding.legacyUploadId = legacyUploadId;
    if (rawStorageKey !== undefined) finding.rawStorageKey = rawStorageKey;
    const currentVariant = finding.variants.find((item) => item.fingerprint === fingerprint);
    if (currentVariant) {
        currentVariant.lastSeenAt = now;
        currentVariant.lastRunId = run.runId;
        currentVariant.occurrenceCount += 1;
    } else {
        finding.variants.push({ fingerprint, values: variant, firstSeenAt: now, lastSeenAt: now, firstRunId: run.runId, lastRunId: run.runId, occurrenceCount: 1 });
    }
    await finding.save({ session });
    return { inserted: false };
};

const findDanglingReferences = async (rows, session) => {
    const trainerIds = [...new Set(rows.filter((row) => isValidScalarObjectId(row.trainer)).map((row) => String(row.trainer)))];
    const clientIds = [...new Set(rows.filter((row) => isValidScalarObjectId(row.client)).map((row) => String(row.client)))];
    const folderIds = [...new Set(rows.filter((row) => isValidScalarObjectId(row.folder)).map((row) => String(row.folder)))];
    // MongoDB/Mongoose do not support parallel operations on one transaction session.
    const trainers = await User.find({ _id: { $in: trainerIds } }).select('_id role').session(session).lean();
    const clients = await User.find({ _id: { $in: clientIds } }).select('_id role trainer').session(session).lean();
    const folders = await ClientFolder.find({ _id: { $in: folderIds } }).select('_id trainer client').session(session).lean();
    return {
        trainers: new Map(trainers.map((row) => [String(row._id), row])),
        clients: new Map(clients.map((row) => [String(row._id), row])),
        folders: new Map(folders.map((row) => [String(row._id), row])),
    };
};

const addRowFindings = async ({ session, run, row, keyRecord, references }) => {
    const codes = [];
    const keyProblem = validateExactLegacyStorageKey(row.storageKey);
    if (keyProblem) codes.push(keyProblem);
    if (!isValidScalarObjectId(row.trainer)) codes.push(row.trainer == null ? 'missing_trainer_id' : 'malformed_owner_id');
    if (!isValidScalarObjectId(row.client)) codes.push(row.client == null ? 'missing_client_id' : 'malformed_owner_id');
    if (!isValidScalarObjectId(row._id)) codes.push('missing_source_file_id');
    if (!Object.hasOwn(row, 'folder')) codes.push('missing_folder_field');
    else if (row.folder != null && !isValidScalarObjectId(row.folder)) codes.push('malformed_owner_id');
    if (!['pending', 'uploaded', 'failed'].includes(row.status)) codes.push('unknown_upload_status');
    const trainer = isValidScalarObjectId(row.trainer) ? references.trainers.get(String(row.trainer)) : null;
    const client = isValidScalarObjectId(row.client) ? references.clients.get(String(row.client)) : null;
    const folder = isValidScalarObjectId(row.folder) ? references.folders.get(String(row.folder)) : null;
    if (isValidScalarObjectId(row.trainer) && (!trainer || trainer.role !== 'trainer')) codes.push('dangling_trainer_reference');
    if (isValidScalarObjectId(row.client) && (!client || client.role !== 'client')) codes.push('dangling_client_reference');
    if (trainer && client && String(client.trainer ?? '') !== String(trainer._id)) codes.push('client_trainer_mismatch');
    if (isValidScalarObjectId(row.folder) && !folder) codes.push('dangling_folder_reference');
    if (folder && (String(folder.trainer) !== String(row.trainer) || String(folder.client) !== String(row.client))) codes.push('folder_ownership_mismatch');
    if (!keyProblem && isValidScalarObjectId(row.trainer) && isValidScalarObjectId(row.client) &&
        !row.storageKey.startsWith(`client-files/${row.trainer}/${row.client}/`)) {
        codes.push('malformed_storage_key');
    }

    for (const code of new Set(codes)) {
        await recordFinding({
            session,
            run,
            row,
            findingCode: code,
            legacyUploadId: keyRecord?.legacyUploadId ?? null,
            rawStorageKey: row.storageKey,
        });
    }
    return codes;
};

const clearLedgerSourceAssociation = (ledger) => {
    ledger.trainerId = null;
    ledger.clientId = null;
    ledger.sourceFileId = null;
    ledger.folderId = null;
    ledger.folderKnown = false;
    ledger.sourceUploadStatus = null;
    ledger.issuedAt = null;
    ledger.expiresAt = null;
    ledger.expiryKnown = false;
    ledger.sourceCreatedAt = null;
    ledger.sourceUpdatedAt = null;
    ledger.recordState = 'unresolved';
};

const unsetAuthoritativeAssociation = async ({ session, run, ledger, duplicateRows }) => {
    const legacyUploadId = ledger.legacyUploadId;
    for (const duplicate of duplicateRows) {
        await recordFinding({
            session,
            run,
            row: duplicate,
            findingCode: 'duplicate_source_storage_key',
            legacyUploadId,
            values: sourceVariant(duplicate),
            rawStorageKey: duplicate.storageKey,
        });
    }
    clearLedgerSourceAssociation(ledger);
    await ledger.save({ session });
};

const recordSourceRow = async ({ session, run, row, references }) => {
    const keyProblem = validateExactLegacyStorageKey(row.storageKey);
    if (keyProblem === 'missing_storage_key' || typeof row.storageKey !== 'string') {
        await addRowFindings({ session, run, row, references });
        return { inserted: false, unresolved: true, conflict: false };
    }

    const id = createLegacyUploadId({ bucketIdentity: bucketIdentity(), storageKey: row.storageKey });
    let ledger = await LegacyUpload.findOne({ storageKey: row.storageKey }).session(session);
    const ledgerBySource = row._id
        ? await LegacyUpload.findOne({ sourceFileId: row._id }).session(session)
        : null;
    const sourceStatusValid = ['pending', 'uploaded', 'failed'].includes(row.status);
    const ownerValid = isValidScalarObjectId(row.trainer) && isValidScalarObjectId(row.client);
    const scopeValid = ownerValid && row.storageKey.startsWith(`client-files/${row.trainer}/${row.client}/`);
    const trainer = ownerValid ? references.trainers.get(String(row.trainer)) : null;
    const client = ownerValid ? references.clients.get(String(row.client)) : null;
    const folder = isValidScalarObjectId(row.folder) ? references.folders.get(String(row.folder)) : null;
    const referencesValid = ownerValid && trainer?.role === 'trainer' && client?.role === 'client' &&
        String(client.trainer ?? '') === String(trainer._id) &&
        (row.folder == null || (folder && String(folder.trainer) === String(row.trainer) && String(folder.client) === String(row.client)));
    const hasSafeAssociation = !keyProblem && scopeValid && sourceStatusValid && ownerValid && referencesValid &&
        Object.hasOwn(row, 'folder') && (row.folder == null || isValidScalarObjectId(row.folder));

    if (ledgerBySource && ledgerBySource.storageKey !== row.storageKey) {
        const previous = {
            legacyUploadId: ledgerBySource.legacyUploadId,
            storageKey: ledgerBySource.storageKey,
            trainerId: ledgerBySource.trainerId ? String(ledgerBySource.trainerId) : null,
            clientId: ledgerBySource.clientId ? String(ledgerBySource.clientId) : null,
            folderId: ledgerBySource.folderId ? String(ledgerBySource.folderId) : null,
        };
        clearLedgerSourceAssociation(ledgerBySource);
        await ledgerBySource.save({ session });
        if (!ledger) {
            ledger = new LegacyUpload({
                legacyUploadId: id,
                bucketIdentity: bucketIdentity(),
                storageKey: row.storageKey,
                trainerId: null,
                clientId: null,
                sourceFileId: null,
                folderId: null,
                folderKnown: false,
                origin: 'backfill',
                protocol: 'legacy-direct',
                sourceUploadStatus: null,
                expiresAt: null,
                expiryKnown: false,
                recordState: 'unresolved',
            });
            await ledger.save({ session });
        } else {
            clearLedgerSourceAssociation(ledger);
            await ledger.save({ session });
        }
        await recordFinding({
            session, run, row, findingCode: 'conflicting_existing_ledger',
            legacyUploadId: ledger.legacyUploadId,
            values: { source: sourceVariant(row), priorLedger: previous },
            rawStorageKey: row.storageKey,
        });
        return { inserted: !ledgerBySource, unresolved: true, conflict: true };
    }

    if (!ledger) {
        ledger = new LegacyUpload({
            legacyUploadId: id,
            bucketIdentity: bucketIdentity(),
            storageKey: row.storageKey,
            trainerId: ownerValid ? row.trainer : null,
            clientId: ownerValid ? row.client : null,
            sourceFileId: row._id,
            folderId: isValidScalarObjectId(row.folder) ? row.folder : null,
            folderKnown: Object.hasOwn(row, 'folder'),
            origin: 'backfill',
            protocol: 'legacy-direct',
            sourceUploadStatus: sourceStatusValid ? row.status : null,
            issuedAt: null,
            expiresAt: row.uploadExpiresAt ?? null,
            expiryKnown: row.uploadExpiresAt instanceof Date && !Number.isNaN(row.uploadExpiresAt.getTime()),
            sourceCreatedAt: row.createdAt ?? null,
            sourceUpdatedAt: row.updatedAt ?? null,
            recordState: hasSafeAssociation ? 'captured' : 'unresolved',
        });
        await ledger.save({ session });
        await addRowFindings({ session, run, row, keyRecord: ledger, references });
        return { inserted: true, unresolved: ledger.recordState === 'unresolved', conflict: false };
    }

    if (ledger.legacyUploadId !== id || ledger.bucketIdentity !== bucketIdentity()) {
        await recordFinding({ session, run, row, findingCode: 'conflicting_existing_ledger', legacyUploadId: ledger.legacyUploadId, values: { current: sourceVariant(row), ledger: { legacyUploadId: ledger.legacyUploadId, bucketIdentity: ledger.bucketIdentity, sourceFileId: ledger.sourceFileId ? String(ledger.sourceFileId) : null } }, rawStorageKey: row.storageKey });
        clearLedgerSourceAssociation(ledger);
        await ledger.save({ session });
        return { inserted: false, unresolved: true, conflict: true };
    }

    if (ledger.sourceFileId && String(ledger.sourceFileId) !== String(row._id)) {
        const duplicateRows = await ClientFile.find({ storageKey: row.storageKey }).session(session).lean();
        await unsetAuthoritativeAssociation({ session, run, ledger, duplicateRows });
        return { inserted: false, unresolved: true, conflict: true };
    }

    if (ledger.sourceFileId && String(ledger.sourceFileId) === String(row._id)) {
        const sourceMatches = String(ledger.trainerId ?? '') === String(row.trainer ?? '') &&
            String(ledger.clientId ?? '') === String(row.client ?? '') &&
            String(ledger.folderId ?? '') === String(row.folder ?? '') &&
            ledger.folderKnown === Object.hasOwn(row, 'folder') &&
            ledger.sourceUploadStatus === (sourceStatusValid ? row.status : null) &&
            ledger.expiryKnown === (row.uploadExpiresAt instanceof Date && !Number.isNaN(row.uploadExpiresAt.getTime())) &&
            (ledger.expiresAt?.getTime?.() ?? null) === (row.uploadExpiresAt instanceof Date ? row.uploadExpiresAt.getTime() : null) &&
            (ledger.sourceCreatedAt?.getTime?.() ?? null) === (row.createdAt instanceof Date ? row.createdAt.getTime() : null) &&
            (ledger.sourceUpdatedAt?.getTime?.() ?? null) === (row.updatedAt instanceof Date ? row.updatedAt.getTime() : null);
        if (!sourceMatches) {
            await recordFinding({ session, run, row, findingCode: 'conflicting_existing_ledger', legacyUploadId: ledger.legacyUploadId, values: { current: sourceVariant(row), ledger: { trainerId: ledger.trainerId ? String(ledger.trainerId) : null, clientId: ledger.clientId ? String(ledger.clientId) : null, folderId: ledger.folderId ? String(ledger.folderId) : null, sourceUploadStatus: ledger.sourceUploadStatus } }, rawStorageKey: row.storageKey });
            clearLedgerSourceAssociation(ledger);
            await ledger.save({ session });
            return { inserted: false, unresolved: true, conflict: true };
        }
        if (ledger.recordState !== 'captured') {
            await recordFinding({
                session,
                run,
                row,
                findingCode: 'conflicting_existing_ledger',
                legacyUploadId: ledger.legacyUploadId,
                values: { current: sourceVariant(row), ledgerState: ledger.recordState },
                rawStorageKey: row.storageKey,
            });
            return { inserted: false, unresolved: true, conflict: true };
        }
        await addRowFindings({ session, run, row, keyRecord: ledger, references });
        return { inserted: false, unresolved: ledger.recordState === 'unresolved', conflict: false };
    }

    if (!ledger.sourceFileId && ledger.recordState === 'unresolved') {
        const duplicateRows = await ClientFile.find({ storageKey: row.storageKey }).session(session).lean();
        if (duplicateRows.length > 1) {
            await unsetAuthoritativeAssociation({ session, run, ledger, duplicateRows });
            return { inserted: false, unresolved: true, conflict: true };
        }
        await recordFinding({ session, run, row, findingCode: 'conflicting_existing_ledger', legacyUploadId: ledger.legacyUploadId, values: { current: sourceVariant(row), ledgerState: ledger.recordState }, rawStorageKey: row.storageKey });
        return { inserted: false, unresolved: true, conflict: true };
    }

    await recordFinding({ session, run, row, findingCode: 'conflicting_existing_ledger', legacyUploadId: ledger.legacyUploadId, rawStorageKey: row.storageKey });
    clearLedgerSourceAssociation(ledger);
    await ledger.save({ session });
    return { inserted: false, unresolved: true, conflict: true };
};

const verifyIndexes = async (model, expected) => {
    let actual;
    try {
        actual = await model.collection.indexes();
    } catch (error) {
        if (error?.codeName === 'NamespaceNotFound' || error?.code === 26) actual = [];
        else throw error;
    }
    return expected.map((definition) => {
        const match = actual.find((index) =>
            JSON.stringify(index.key) === JSON.stringify(definition.key) &&
            Boolean(index.unique) === Boolean(definition.unique) &&
            JSON.stringify(index.partialFilterExpression ?? null) === JSON.stringify(definition.partialFilterExpression ?? null)
        );
        const valid = Boolean(match);
        return { collection: model.collection.collectionName, name: definition.name, valid, presentName: match?.name ?? null };
    });
};

const countDuplicateKeys = async (model, field) => {
    try {
        return await model.aggregate([
            { $group: { _id: `$${field}`, count: { $sum: 1 } } },
            { $match: { count: { $gt: 1 } } },
            { $count: 'duplicateGroups' },
        ]).allowDiskUse(true);
    } catch (error) {
        if (error?.codeName === 'NamespaceNotFound' || error?.code === 26) return [];
        throw error;
    }
};

const countDuplicateObjectIds = async (model, field) => {
    try {
        return await model.aggregate([
            { $match: { [field]: { $type: 'objectId' } } },
            { $group: { _id: `$${field}`, count: { $sum: 1 } } },
            { $match: { count: { $gt: 1 } } },
            { $count: 'duplicateGroups' },
        ]).allowDiskUse(true);
    } catch (error) {
        if (error?.codeName === 'NamespaceNotFound' || error?.code === 26) return [];
        throw error;
    }
};

const countDuplicateActiveJobs = async () => {
    try {
        return await LegacyUploadBackfillRun.aggregate([
            { $match: { state: 'running' } },
            { $group: { _id: '$jobKey', count: { $sum: 1 } } },
            { $match: { count: { $gt: 1 } } },
            { $count: 'duplicateGroups' },
        ]).allowDiskUse(true);
    } catch (error) {
        if (error?.codeName === 'NamespaceNotFound' || error?.code === 26) return [];
        throw error;
    }
};

const getDuplicateSourceKeys = async () => {
    try {
        const rows = await ClientFile.aggregate([
            { $match: { storageKey: { $type: 'string' } } },
            { $group: { _id: '$storageKey', count: { $sum: 1 } } },
            { $match: { count: { $gt: 1 } } },
            { $project: { _id: 1 } },
        ]).allowDiskUse(true);
        return new Set(rows.map((row) => row._id));
    } catch (error) {
        if (error?.codeName === 'NamespaceNotFound' || error?.code === 26) return new Set();
        throw error;
    }
};

const countUnrepresentedRows = async ({ highWaterId, session }) => {
    if (!highWaterId) return 0;
    const matches = await ClientFile.aggregate([
        { $match: { _id: { $lte: highWaterId } } },
        { $lookup: {
            from: LegacyUpload.collection.collectionName,
            let: { sourceId: '$_id' },
            pipeline: [{ $match: { $expr: { $and: [
                { $eq: ['$sourceFileId', '$$sourceId'] },
                { $eq: ['$recordState', 'captured'] },
            ] } } }, { $limit: 1 }],
            as: 'ledgerAssociation',
        } },
        { $lookup: {
            from: LegacyUploadBackfillFinding.collection.collectionName,
            let: { sourceId: '$_id' },
            pipeline: [{ $match: { $expr: { $and: [
                { $eq: ['$sourceFileId', '$$sourceId'] },
                { $eq: ['$state', 'unresolved'] },
            ] } } }, { $limit: 1 }],
            as: 'findingAssociation',
        } },
        { $match: { $expr: { $and: [
            { $eq: [{ $size: '$ledgerAssociation' }, 0] },
            { $eq: [{ $size: '$findingAssociation' }, 0] },
        ] } } },
        { $count: 'unrepresented' },
    ]).session(session);
    return matches[0]?.unrepresented ?? 0;
};

export const runLegacyUploadPreflight = async () => {
    const sourceKeyIndex = await verifyIndexes(ClientFile, [
        {
            key: { storageKey: 1 },
            unique: true,
            partialFilterExpression: { storageKey: { $type: 'string' } },
            name: 'storageKey_string_unique',
        },
    ]);
    const ledgerIndexes = await verifyIndexes(LegacyUpload, [
        { key: { legacyUploadId: 1 }, unique: true, name: 'legacyUploadId_unique' },
        { key: { storageKey: 1 }, unique: true, name: 'legacy_storageKey_unique' },
        { key: { sourceFileId: 1 }, unique: true, partialFilterExpression: { sourceFileId: { $type: 'objectId' } }, name: 'legacy_sourceFileId_unique' },
    ]);
    const runIndexes = await verifyIndexes(LegacyUploadBackfillRun, [
        { key: { runId: 1 }, unique: true, name: 'legacy_backfill_runId_unique' },
        { key: { jobKey: 1 }, unique: true, partialFilterExpression: { state: 'running' }, name: 'legacy_backfill_one_active_job' },
    ]);
    const findingIndexes = await verifyIndexes(LegacyUploadBackfillFinding, [
        { key: { findingId: 1 }, unique: true, name: 'legacy_findingId_unique' },
    ]);
    const [sourceDuplicateGroups, ledgerIdDuplicateGroups, ledgerKeyDuplicateGroups, ledgerSourceDuplicateGroups, runIdDuplicateGroups, activeRunDuplicateGroups, findingIdDuplicateGroups] = await Promise.all([
        countDuplicateKeys(ClientFile, 'storageKey'),
        countDuplicateKeys(LegacyUpload, 'legacyUploadId'),
        countDuplicateKeys(LegacyUpload, 'storageKey'),
        countDuplicateObjectIds(LegacyUpload, 'sourceFileId'),
        countDuplicateKeys(LegacyUploadBackfillRun, 'runId'),
        countDuplicateActiveJobs(),
        countDuplicateKeys(LegacyUploadBackfillFinding, 'findingId'),
    ]);
    const duplicateSourceKeys = await getDuplicateSourceKeys();
    let malformedSourceRows = 0;
    let conflictingLedgerRecords = 0;
    const sourceCursor = ClientFile.find({}).select('_id trainer client folder storageKey status uploadExpiresAt createdAt updatedAt').lean().cursor();
    for await (const source of sourceCursor) {
        const keyProblem = validateExactLegacyStorageKey(source.storageKey);
        const ownerValid = isValidScalarObjectId(source.trainer) && isValidScalarObjectId(source.client);
        const scopeValid = ownerValid && typeof source.storageKey === 'string' &&
            source.storageKey.startsWith(`client-files/${source.trainer}/${source.client}/`);
        if (keyProblem || !ownerValid || !scopeValid) malformedSourceRows += 1;
        if (typeof source.storageKey === 'string' && source.storageKey) {
            const existing = await LegacyUpload.findOne({ storageKey: source.storageKey }).lean();
            if (existing) {
                const expectedId = createLegacyUploadId({ bucketIdentity: bucketIdentity(), storageKey: source.storageKey });
                const snapshotConflict = existing.recordState === 'captured' && !duplicateSourceKeys.has(source.storageKey) && (
                    String(existing.sourceFileId ?? '') !== String(source._id) ||
                    String(existing.trainerId ?? '') !== String(source.trainer ?? '') ||
                    String(existing.clientId ?? '') !== String(source.client ?? '') ||
                    String(existing.folderId ?? '') !== String(source.folder ?? '') ||
                    existing.folderKnown !== Object.hasOwn(source, 'folder') ||
                    existing.sourceUploadStatus !== source.status ||
                    existing.expiryKnown !== (source.uploadExpiresAt instanceof Date && !Number.isNaN(source.uploadExpiresAt.getTime())) ||
                    (existing.expiresAt?.getTime?.() ?? null) !== (source.uploadExpiresAt instanceof Date ? source.uploadExpiresAt.getTime() : null) ||
                    (existing.sourceCreatedAt?.getTime?.() ?? null) !== (source.createdAt instanceof Date ? source.createdAt.getTime() : null) ||
                    (existing.sourceUpdatedAt?.getTime?.() ?? null) !== (source.updatedAt instanceof Date ? source.updatedAt.getTime() : null)
                );
                if (existing.legacyUploadId !== expectedId || existing.bucketIdentity !== bucketIdentity() || snapshotConflict) {
                    conflictingLedgerRecords += 1;
                }
            }
        }
        const existingSource = await LegacyUpload.findOne({ sourceFileId: source._id }).select('storageKey recordState').lean();
        if (existingSource && existingSource.storageKey !== source.storageKey) conflictingLedgerRecords += 1;
    }
    const duplicateCounts = {
        source: sourceDuplicateGroups[0]?.duplicateGroups ?? 0,
        ledgerIds: ledgerIdDuplicateGroups[0]?.duplicateGroups ?? 0,
        ledgerKeys: ledgerKeyDuplicateGroups[0]?.duplicateGroups ?? 0,
        ledgerSourceFiles: ledgerSourceDuplicateGroups[0]?.duplicateGroups ?? 0,
        runIds: runIdDuplicateGroups[0]?.duplicateGroups ?? 0,
        activeRunJobs: activeRunDuplicateGroups[0]?.duplicateGroups ?? 0,
        findingIds: findingIdDuplicateGroups[0]?.duplicateGroups ?? 0,
        malformedSourceRows,
        conflictingLedgerRecords,
    };
    const indexes = [...sourceKeyIndex, ...ledgerIndexes, ...runIndexes, ...findingIndexes];
    const requiredIndexes = [...ledgerIndexes, ...runIndexes, ...findingIndexes];
    return {
        target: { databaseName: mongoose.connection.name, host: mongoose.connection.host },
        bucketIdentity: bucketIdentity(),
        indexes,
        duplicateCounts,
        canWrite: requiredIndexes.every((index) => index.valid) && duplicateCounts.ledgerIds === 0 &&
            duplicateCounts.ledgerKeys === 0 && duplicateCounts.ledgerSourceFiles === 0 &&
            duplicateCounts.runIds === 0 && duplicateCounts.activeRunJobs === 0 &&
            duplicateCounts.findingIds === 0 && duplicateCounts.conflictingLedgerRecords === 0,
    };
};

export const createLegacyUploadBackfillRun = async ({ kind, jobKey = LEGACY_UPLOAD_BACKFILL_JOB_KEY }) => {
    assertClientFilesTransactionSupport();
    const runId = randomUUID();
    const highWater = await ClientFile.findOne({}).sort({ _id: -1 }).select('_id').lean();
    const run = await LegacyUploadBackfillRun.create({
        jobKey,
        runId,
        kind,
        state: 'pending',
        highWaterId: highWater?._id ?? null,
        lastProcessedId: null,
    });
    const leaseToken = randomUUID();
    const claimed = await LegacyUploadBackfillRun.findOneAndUpdate(
        { _id: run._id, state: 'pending' },
        { $set: { state: 'running', leaseToken, leaseExpiresAt: new Date(Date.now() + LEASE_MS), startedAt: new Date() } },
        { returnDocument: 'after' }
    ).select('+leaseToken');
    if (!claimed) {
        await LegacyUploadBackfillRun.deleteOne({ _id: run._id, state: 'pending' });
        throw new Error('Could not claim the new legacy backfill run; another worker may be active');
    }
    return { runId, leaseToken };
};

export const resumeLegacyUploadBackfillRun = async ({ runId }) => {
    assertClientFilesTransactionSupport();
    const now = new Date();
    const leaseToken = randomUUID();
    const run = await LegacyUploadBackfillRun.findOneAndUpdate(
        { runId, $or: [{ state: 'failed' }, { state: 'running', leaseExpiresAt: { $lte: now } }] },
        { $set: { state: 'running', leaseToken, leaseExpiresAt: new Date(now.getTime() + LEASE_MS), lastFailureCategory: null } },
        { returnDocument: 'after' }
    ).select('+leaseToken');
    if (!run) throw new Error('Run is not failed or its worker lease has not expired');
    return { runId, leaseToken };
};

const persistPage = async ({ runId, leaseToken }) => {
    let outcome;
    await runClientFilesTransaction(async (session) => {
        const run = await LegacyUploadBackfillRun.findOne({
            runId,
            state: 'running',
            leaseToken,
            leaseExpiresAt: { $gt: new Date() },
        }).select('+leaseToken').session(session);
        if (!run) throw new Error('Legacy backfill lease is no longer valid');
        const query = {};
        if (run.lastProcessedId) query._id = { $gt: run.lastProcessedId };
        if (run.highWaterId) query._id = { ...(query._id ?? {}), $lte: run.highWaterId };
        const rows = run.highWaterId
            ? await ClientFile.find(query).sort({ _id: 1 }).limit(LEGACY_UPLOAD_BACKFILL_PAGE_SIZE).session(session).lean()
            : [];
        if (rows.length === 0) {
            const unrepresented = await countUnrepresentedRows({ highWaterId: run.highWaterId, session });
            if (unrepresented > 0) throw new Error(`Final anti-join found ${unrepresented} unrepresented source rows`);
            const unresolved = await LegacyUploadBackfillFinding.countDocuments({ state: 'unresolved' }).session(session);
            const state = unresolved === 0 ? 'completed' : 'completed_with_unresolved';
            const committed = await LegacyUploadBackfillRun.findOneAndUpdate({
                _id: run._id,
                state: 'running',
                leaseToken,
                checkpointVersion: run.checkpointVersion,
                leaseExpiresAt: { $gt: new Date() },
            }, { $set: {
                state,
                completedAt: new Date(),
                leaseToken: null,
                leaseExpiresAt: null,
            } }, { returnDocument: 'after', session });
            if (!committed) throw new Error('Backfill lease or checkpoint changed before completion');
            outcome = { done: true, state, count: 0, unresolved, unrepresented };
            return;
        }

        const references = await findDanglingReferences(rows, session);
        const pageCounts = { inserted: 0, matchedExisting: 0, unresolved: 0, conflicts: 0 };
        for (const row of rows) {
            const result = await recordSourceRow({ session, run, row, references });
            if (result.inserted) pageCounts.inserted += 1;
            else pageCounts.matchedExisting += 1;
            if (result.unresolved) pageCounts.unresolved += 1;
            if (result.conflict) pageCounts.conflicts += 1;
        }
        const committed = await LegacyUploadBackfillRun.findOneAndUpdate({
            _id: run._id,
            state: 'running',
            leaseToken,
            checkpointVersion: run.checkpointVersion,
            leaseExpiresAt: { $gt: new Date() },
        }, {
            $set: {
                lastProcessedId: rows.at(-1)._id,
                leaseExpiresAt: new Date(Date.now() + LEASE_MS),
            },
            $inc: {
                checkpointVersion: 1,
                'counts.scanned': rows.length,
                'counts.inserted': pageCounts.inserted,
                'counts.matchedExisting': pageCounts.matchedExisting,
                'counts.unresolved': pageCounts.unresolved,
                'counts.conflicts': pageCounts.conflicts,
            },
        }, { returnDocument: 'after', session });
        if (!committed) throw new Error('Backfill lease or checkpoint changed before page commit');
        outcome = { done: false, count: rows.length, lastProcessedId: String(run.lastProcessedId), ...pageCounts };
    }, transactionFailure);
    return outcome;
};

export const executeLegacyUploadBackfill = async ({ runId, leaseToken }) => {
    assertClientFilesTransactionSupport();
    try {
        while (true) {
            const result = await persistPage({ runId, leaseToken });
            if (result.done) return result;
            if (result.count === 0) return result;
        }
    } catch (error) {
        await LegacyUploadBackfillRun.updateOne(
            { runId, state: 'running', leaseToken },
            { $set: { state: 'failed', lastFailureCategory: 'page_processing_failed', leaseToken: null, leaseExpiresAt: null } }
        ).catch(() => {});
        throw error;
    }
};

export const getLegacyUploadBackfillRun = (runId) =>
    LegacyUploadBackfillRun.findOne({ runId }).select('+leaseToken');

export const LEGACY_UPLOAD_BACKFILL_DEFAULTS = Object.freeze({
    jobKey: LEGACY_UPLOAD_BACKFILL_JOB_KEY,
    pageSize: LEGACY_UPLOAD_BACKFILL_PAGE_SIZE,
});
