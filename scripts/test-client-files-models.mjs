import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import ClientFile from '../src/modules/client-files/client-file.model.js';
import ClientFolder from '../src/modules/client-files/client-folder.model.js';
import UploadAttempt from '../src/modules/client-files/upload-attempt.model.js';
import PromotionOperation from '../src/modules/client-files/promotion-operation.model.js';
import DeletionOperation from '../src/modules/client-files/deletion-operation.model.js';
import DeletionOperationItem from '../src/modules/client-files/deletion-operation-item.model.js';

const trainer = new mongoose.Types.ObjectId();
const client = new mongoose.Types.ObjectId();
const parent = new mongoose.Types.ObjectId();

const expectInvalid = async (name, doc) => {
    await assert.rejects(doc.validate(), (error) => {
        assert.equal(error.name, 'ValidationError', `${name}: expected validation error`);
        return true;
    });
    console.log(`PASS: ${name}`);
};

const folderBase = { trainer, client, name: 'Progress' };
const fileBase = {
    trainer,
    client,
    name: 'plan.pdf',
    originalName: 'plan.pdf',
    storageKey: `client-files/${trainer}/${client}/random-object`,
    mimeType: 'application/pdf',
    size: 123,
    category: 'pdf',
};

await expectInvalid('Folder requires trainer, client, and name', new ClientFolder());
await new ClientFolder(folderBase).validate();
console.log('PASS: Valid root folder');
const internalStateFolder = new ClientFolder(folderBase);
assert.equal(internalStateFolder.deletionStatus, 'active');
assert.equal(internalStateFolder.toJSON().deletionStatus, 'active');
assert.equal(Object.hasOwn(internalStateFolder.toJSON(), 'deletionAttemptId'), false);
console.log('PASS: Deletion status is serializable while lock internals stay hidden');
await new ClientFolder({ ...folderBase, parent }).validate();
console.log('PASS: Valid nested folder reference');
const selfParent = new mongoose.Types.ObjectId();
await expectInvalid(
    'Folder cannot be its own parent',
    new ClientFolder({ ...folderBase, _id: selfParent, parent: selfParent })
);
await expectInvalid(
    'Folder name cannot be empty',
    new ClientFolder({ ...folderBase, name: '   ' })
);

const validFile = new ClientFile(fileBase);
await validFile.validate();
assert.equal(validFile.status, 'pending');
console.log('PASS: Valid file metadata and pending default');
await new ClientFile({ ...fileBase, folder: parent, status: 'uploaded' }).validate();
console.log('PASS: Valid file folder and uploaded status');
const pendingRootOne = new ClientFile({ ...fileBase, storageKey: null });
const pendingRootTwo = new ClientFile({ ...fileBase, storageKey: null, name: 'another.pdf' });
await pendingRootOne.validate();
await pendingRootTwo.validate();
assert.equal(pendingRootOne.storageKey, null);
assert.equal(pendingRootOne.toJSON().storageKey, undefined);
console.log('PASS: Multiple pending files support null internal keys and JSON omits storage keys');
await expectInvalid('Uploaded file requires permanent storage key', new ClientFile({ ...fileBase, storageKey: null, status: 'uploaded' }));
await new ClientFile({ ...fileBase, name: 'Renamed plan.pdf' }).validate();
console.log('PASS: Separate display name supports file rename');
await expectInvalid('File requires ownership and metadata fields', new ClientFile());
await expectInvalid('Unsupported MIME type rejected', new ClientFile({ ...fileBase, mimeType: 'application/x-msdownload' }));
await expectInvalid('Unsupported category rejected', new ClientFile({ ...fileBase, category: 'archive' }));
await expectInvalid('MIME/category mismatch rejected', new ClientFile({ ...fileBase, category: 'document' }));
await expectInvalid('Zero file size rejected', new ClientFile({ ...fileBase, size: 0 }));
await expectInvalid('Fractional file size rejected', new ClientFile({ ...fileBase, size: 1.5 }));
await expectInvalid('Invalid upload status rejected', new ClientFile({ ...fileBase, status: 'complete' }));
await expectInvalid('Storage key outside trainer/client scope rejected', new ClientFile({ ...fileBase, storageKey: 'other-scope/file.pdf' }));

const folderIndexes = ClientFolder.schema.indexes();
assert(folderIndexes.some(([keys]) =>
    keys.trainer === 1 && keys.client === 1 && keys.parent === 1 && keys.createdAt === -1
));
console.log('PASS: Folder listing index declared');

const fileIndexes = ClientFile.schema.indexes();
assert(fileIndexes.some(([keys, options]) => keys.storageKey === 1 && options.unique && options.name === 'storageKey_string_unique' && options.partialFilterExpression?.storageKey?.$type === 'string'));
assert(fileIndexes.some(([keys]) =>
    keys.trainer === 1 && keys.client === 1 && keys.folder === 1 && keys.createdAt === -1
));
assert(fileIndexes.some(([keys]) =>
    keys.trainer === 1 && keys.client === 1 && keys.status === 1 && keys.createdAt === -1
));
console.log('PASS: File unique storage key and listing indexes declared');

const attemptId = '550e8400-e29b-41d4-a716-446655440000';
const promotionId = '550e8400-e29b-41d4-a716-446655440001';
const fileId = new mongoose.Types.ObjectId();
const attempt = new UploadAttempt({
    uploadAttemptId: attemptId, trainer, client, file: fileId, folder: null,
    stagingKey: `client-file-staging/${trainer}/${client}/${attemptId}`,
    expectedMimeType: 'application/pdf', expectedSize: 123,
    signedMetadata: { uploadAttemptId: attemptId }, sourceEtag: null,
    issuedAt: new Date('2026-01-01T00:00:00Z'), expiresAt: new Date('2026-01-01T00:05:00Z'),
});
await attempt.validate();
attempt.transitionTo('object_verified');
await attempt.validate();
assert.throws(() => attempt.transitionTo('promoted'), /Invalid upload attempt state transition/);
attempt.$locals.persistedState = 'promoted';
attempt.state = 'issued';
await expectInvalid('Direct invalid upload attempt state change rejected', attempt);
await expectInvalid('Upload attempt identity metadata must match', new UploadAttempt({
    uploadAttemptId: attemptId, trainer, client, file: fileId,
    stagingKey: `client-file-staging/${trainer}/${client}/${attemptId}`,
    expectedMimeType: 'application/pdf', expectedSize: 123,
    signedMetadata: { uploadAttemptId: promotionId }, issuedAt: new Date(), expiresAt: new Date(Date.now() + 1000),
}));
console.log('PASS: Upload attempt validation and state transition rules');

const promotion = new PromotionOperation({
    promotionOperationId: promotionId, uploadAttempt: new mongoose.Types.ObjectId(), uploadAttemptId: attemptId,
    file: fileId, trainer, client, folder: null,
    sourceKey: `client-file-staging/${trainer}/${client}/${attemptId}`,
    sourceEtag: 'opaque-etag', destinationKey: `client-files/${trainer}/${client}/${fileId}/${promotionId}`,
    expectedMetadata: { objectType: 'promoted-file', uploadAttemptId: attemptId, promotionOperationId: promotionId, fileId: String(fileId) },
    expectedContentType: 'application/pdf', expectedContentLength: 123,
});
await promotion.validate();
promotion.transitionTo('copying');
await promotion.validate();
assert.throws(() => promotion.transitionTo('allocated'), /Invalid promotion operation state transition/);
console.log('PASS: Promotion operation validation and state transition rules');

const deletionId = '550e8400-e29b-41d4-a716-446655440002';
const deletion = new DeletionOperation({ deletionOperationId: deletionId, trainer, client, scopeType: 'folder', rootFolder: parent });
await deletion.validate();
const deletionItem = new DeletionOperationItem({
    deletionOperation: deletion._id, deletionOperationId: deletionId, trainer, client, file: fileId,
    promotionOperation: promotion._id, promotionOperationId: promotionId,
    destinationKey: promotion.destinationKey,
    tombstoneMetadata: { objectType: 'deletion-tombstone', deletionOperationId: deletionId, promotionOperationId: promotionId },
});
await deletionItem.validate();
deletionItem.transitionTo('writing_tombstone');
await deletionItem.validate();
assert.throws(() => deletionItem.transitionTo('pending'), /Invalid deletion item state transition/);
assert(DeletionOperationItem.schema.indexes().some(([keys, options]) => keys.deletionOperation === 1 && keys.destinationKey === 1 && options.unique));
assert(PromotionOperation.schema.indexes().some(([keys, options]) => keys.destinationKey === 1 && options.unique));
assert(UploadAttempt.schema.indexes().some(([keys, options]) => keys.stagingKey === 1 && options.unique));
assert(UploadAttempt.schema.indexes().some(([keys, options]) => keys.uploadAttemptId === 1 && options.unique));
console.log('PASS: Deletion operation/item validation and unique operation keys');

await mongoose.disconnect();
