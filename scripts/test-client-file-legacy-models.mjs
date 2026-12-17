import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import config from '../src/config/index.js';
import LegacyUpload from '../src/modules/client-files/legacy-upload.model.js';
import LegacyUploadBackfillRun from '../src/modules/client-files/legacy-upload-backfill-run.model.js';
import LegacyUploadBackfillFinding from '../src/modules/client-files/legacy-upload-backfill-finding.model.js';
import {
    createLegacyFindingId,
    createLegacyUploadId,
    validateExactLegacyStorageKey,
} from '../src/modules/client-files/legacy-upload.identity.js';

const bucketIdentity = `${config.r2.accountId || 'account-test'}/${config.r2.bucketName || 'bucket-test'}`;
const trainerId = new mongoose.Types.ObjectId();
const clientId = new mongoose.Types.ObjectId();
const sourceFileId = new mongoose.Types.ObjectId();
const storageKey = `client-files/${trainerId}/${clientId}/exact-key`;
const legacyUploadId = createLegacyUploadId({ bucketIdentity, storageKey });
assert.equal(legacyUploadId, createLegacyUploadId({ bucketIdentity, storageKey }));
assert.notEqual(legacyUploadId, createLegacyUploadId({ bucketIdentity, storageKey: `${storageKey} ` }));
console.log('PASS: Legacy identity is deterministic and preserves exact key bytes');

const findingArgs = { bucketIdentity, sourceFileId, findingCode: 'duplicate_source_storage_key' };
assert.equal(createLegacyFindingId(findingArgs), createLegacyFindingId(findingArgs));
assert.notEqual(createLegacyFindingId(findingArgs), createLegacyFindingId({ ...findingArgs, findingCode: 'malformed_storage_key' }));
console.log('PASS: Finding identity is stable across runs and scoped by source/code');

assert.equal(validateExactLegacyStorageKey(storageKey), null);
assert.equal(validateExactLegacyStorageKey(''), 'missing_storage_key');
assert.equal(validateExactLegacyStorageKey('bad\u0000key'), 'malformed_storage_key');
assert.equal(validateExactLegacyStorageKey('x'.repeat(1025)), 'malformed_storage_key');
console.log('PASS: Exact storage key validation classifies invalid keys without rewriting');

const base = {
    legacyUploadId,
    bucketIdentity,
    storageKey,
    trainerId,
    clientId,
    sourceFileId,
    folderId: null,
    folderKnown: true,
    origin: 'backfill',
    protocol: 'legacy-direct',
    sourceUploadStatus: 'pending',
    expiresAt: null,
    expiryKnown: false,
    recordState: 'captured',
};
await new LegacyUpload(base).validate();
console.log('PASS: Ledger accepts root-level records and unknown expiry');
await assert.rejects(new LegacyUpload({ ...base, sourceUploadStatus: 'complete' }).validate());
await assert.rejects(new LegacyUpload({ ...base, recordState: 'deleted' }).validate());
console.log('PASS: Ledger restricts status and record state');

const sourceIndexes = LegacyUpload.schema.indexes();
assert(sourceIndexes.some(([keys, options]) => keys.storageKey === 1 && options.unique));
assert(sourceIndexes.some(([keys, options]) => keys.legacyUploadId === 1 && options.unique));
assert(sourceIndexes.some(([keys, options]) => keys.sourceFileId === 1 && options.unique && options.partialFilterExpression));
console.log('PASS: Ledger unique key, identity, and source association indexes are declared');

const run = new LegacyUploadBackfillRun({ jobKey: 'logical-job', runId: 'run-1', kind: 'initial', state: 'pending' });
await run.validate();
assert(LegacyUploadBackfillRun.schema.indexes().some(([keys, options]) => keys.jobKey === 1 && options.unique && options.partialFilterExpression?.state === 'running'));
console.log('PASS: Run schema permits multiple historical runs but declares one-active-run index');

const finding = new LegacyUploadBackfillFinding({
    findingId: createLegacyFindingId(findingArgs), bucketIdentity, schemaVersion: 1,
    sourceFileId, findingCode: 'duplicate_source_storage_key', state: 'unresolved',
    firstRunId: 'run-1', lastRunId: 'run-1', firstSeenAt: new Date(), lastSeenAt: new Date(),
    variants: [{ fingerprint: 'fingerprint', values: { owner: 'historical' }, firstSeenAt: new Date(), lastSeenAt: new Date(), firstRunId: 'run-1', lastRunId: 'run-1', occurrenceCount: 1 }],
});
await finding.validate();
assert(LegacyUploadBackfillFinding.schema.indexes().some(([keys, options]) => keys.findingId === 1 && options.unique));
console.log('PASS: Finding schema stores durable variants and unique stable identity');

await mongoose.disconnect();
