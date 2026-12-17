import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import mongoose from 'mongoose';
import config from '../src/config/index.js';
import ClientFile from '../src/modules/client-files/client-file.model.js';
import UploadAttempt from '../src/modules/client-files/upload-attempt.model.js';
import PromotionOperation from '../src/modules/client-files/promotion-operation.model.js';
import DeletionOperation from '../src/modules/client-files/deletion-operation.model.js';
import DeletionOperationItem from '../src/modules/client-files/deletion-operation-item.model.js';

const TESTING_HOST = 'fitlyflow-testing.skptcvb.mongodb.net';
const suffix = crypto.randomUUID().replaceAll('-', '').slice(0, 24);
let createdDatabase = false;
const assertTestingTarget = async () => {
    if (!process.argv.includes('--target=testing')) throw new Error('Refusing to run without --target=testing');
    if (process.env.NODE_ENV === 'production' || process.env.APP_NODE_ENV === 'production') throw new Error('Refusing to run in production mode');
    const uri = new URL(config.database.url ?? '');
    if (uri.hostname.toLowerCase() !== TESTING_HOST) throw new Error('Refusing: active Mongo host is not the Testing host');
    const records = await dns.resolveSrv(`_mongodb._tcp.${TESTING_HOST}`);
    const expected = new Set(records.map((record) => record.name.toLowerCase().replace(/\.$/, '')));
    const actual = (uri.searchParams.get('hosts') || '').split(',').map((host) => host.trim().toLowerCase()).filter(Boolean);
    if (actual.length && actual.some((host) => !expected.has(host.split(':')[0]))) throw new Error('Refusing: URI hosts do not match the Testing cluster');
    uri.pathname = `/ffclientops-${suffix}`;
    return uri.toString();
};

const expectDuplicate = async (promise) => assert.rejects(promise, (error) => error?.code === 11000);
const trainer = new mongoose.Types.ObjectId();
const client = new mongoose.Types.ObjectId();
const fileBase = (name, storageKey = null) => ({
    trainer, client, folder: null, name, originalName: name, storageKey,
    mimeType: 'text/plain', size: 4, category: 'document', status: 'pending',
});

try {
    await mongoose.connect(await assertTestingTarget(), { serverSelectionTimeoutMS: 10000 });
    createdDatabase = true;
    assert.equal(mongoose.connection.name, `ffclientops-${suffix}`);
    await Promise.all([
        ClientFile.createIndexes(), UploadAttempt.createIndexes(), PromotionOperation.createIndexes(),
        DeletionOperation.createIndexes(), DeletionOperationItem.createIndexes(),
    ]);

    await ClientFile.create([fileBase('null-a.txt'), fileBase('null-b.txt')]);
    console.log('PASS: Partial unique storage index permits multiple null pending keys');
    const permanentKey = `client-files/${trainer}/${client}/file/op`;
    await ClientFile.create(fileBase('permanent-a.txt', permanentKey));
    await expectDuplicate(ClientFile.create(fileBase('permanent-b.txt', permanentKey)));
    console.log('PASS: Permanent string storage keys are unique');

    const attemptId = crypto.randomUUID();
    const file = new mongoose.Types.ObjectId();
    const attemptDoc = {
        uploadAttemptId: attemptId, trainer, client, file, folder: null,
        stagingKey: `client-file-staging/${trainer}/${client}/${attemptId}`,
        expectedMimeType: 'text/plain', expectedSize: 4,
        signedMetadata: { uploadAttemptId: attemptId }, sourceEtag: null, state: 'issued',
        issuedAt: new Date(), expiresAt: new Date(Date.now() + 300000),
    };
    await UploadAttempt.create(attemptDoc);
    await expectDuplicate(UploadAttempt.create(attemptDoc));
    console.log('PASS: Upload attempt IDs and staging keys are unique');

    const operationId = crypto.randomUUID();
    const operation = {
        promotionOperationId: operationId, uploadAttempt: new mongoose.Types.ObjectId(), uploadAttemptId: attemptId,
        file, trainer, client, folder: null, sourceKey: attemptDoc.stagingKey, sourceEtag: 'etag',
        destinationKey: `client-files/${trainer}/${client}/${file}/${operationId}`,
        expectedMetadata: { objectType: 'promoted-file', uploadAttemptId: attemptId, promotionOperationId: operationId, fileId: String(file) },
        expectedContentType: 'text/plain', expectedContentLength: 4,
    };
    await PromotionOperation.create(operation);
    await expectDuplicate(PromotionOperation.create(operation));
    console.log('PASS: Promotion IDs and permanent destinations are unique');

    const deletionOperationId = crypto.randomUUID();
    const deletion = await DeletionOperation.create({
        deletionOperationId, trainer, client, scopeType: 'file', rootFile: file,
    });
    const promotion = await PromotionOperation.findOne({ promotionOperationId: operationId });
    const item = {
        deletionOperation: deletion._id, deletionOperationId, trainer, client, file,
        promotionOperation: promotion._id, promotionOperationId: operationId,
        destinationKey: operation.destinationKey,
        tombstoneMetadata: {
            objectType: 'deletion-tombstone', deletionOperationId, promotionOperationId: operationId,
        },
    };
    await DeletionOperationItem.create(item);
    await expectDuplicate(DeletionOperationItem.create(item));
    console.log('PASS: Deletion operation items are unique per permanent destination');
} finally {
    if (mongoose.connection.readyState === 1) {
        if (createdDatabase) await mongoose.connection.dropDatabase();
        await mongoose.disconnect();
    }
}
