import assert from 'node:assert/strict';
import {
    DeleteObjectCommand,
    DeleteObjectsCommand,
    GetObjectCommand,
    HeadObjectCommand,
    PutObjectCommand,
} from '@aws-sdk/client-s3';
import {
    createR2Client,
    deleteObject,
    deleteObjects,
    getR2Client,
    generatePresignedGetUrl,
    generatePresignedPutUrl,
    headObject,
    isR2Configured,
} from '../src/integrations/cloudflare-r2/index.js';
import config from '../src/config/index.js';
import { ApiError } from '../src/utils/ApiError.js';

const configured = {
    accountId: '1234567890abcdef1234567890abcdef',
    accessKeyId: 'access-key',
    secretAccessKey: 'secret-key',
    bucketName: 'private-bucket',
    endpoint: null,
    region: 'auto',
};
const storageDependencies = (send, signUrl) => ({
    client: { send },
    ...(signUrl ? { signUrl } : {}),
});
const expectApiError = async (operation, statusCode, message) => {
    await assert.rejects(operation, (error) => {
        assert.ok(error instanceof ApiError);
        assert.equal(error.statusCode, statusCode);
        assert.equal(error.message, message);
        return true;
    });
};

assert.equal(isR2Configured(configured), true);
assert.equal(isR2Configured({ ...configured, secretAccessKey: null }), false);
assert.equal(isR2Configured({ ...configured, endpoint: 'http://localhost:9000' }), false);
for (const endpoint of [
    'https://storage.example.com',
    'https://1234567890abcdef1234567890abcdef.r2.cloudflarestorage.com.evil.example',
    'https://ffffffffffffffffffffffffffffffff.r2.cloudflarestorage.com',
]) {
    assert.equal(isR2Configured({ ...configured, endpoint }), false);
}
assert.equal(
    isR2Configured({
        ...configured,
        endpoint: 'https://1234567890abcdef1234567890abcdef.r2.cloudflarestorage.com',
    }),
    true
);
Object.assign(config.r2, { ...configured, accessKeyId: null });
assert.equal(isR2Configured(), false);
await expectApiError(
    () => headObject({ key: 'opaque-id' }),
    503,
    'R2 storage is not configured'
);
await expectApiError(
    async () => createR2Client({ ...configured, accessKeyId: null }),
    503,
    'R2 storage is not configured'
);
Object.assign(config.r2, {
    ...configured,
    presignedUrlExpiresIn: 900,
    presignedUrlMaxExpiresIn: 3600,
});

const client = createR2Client(configured);
assert.equal(await client.config.region(), 'auto');
assert.equal(
    (await client.config.endpoint()).hostname,
    '1234567890abcdef1234567890abcdef.r2.cloudflarestorage.com'
);
assert.equal((await client.config.credentials()).accessKeyId, 'access-key');
client.destroy();

const sharedClient = getR2Client();
assert.strictEqual(getR2Client(), sharedClient);
sharedClient.destroy();

const signingClient = createR2Client(configured);
const signedPut = await generatePresignedPutUrl(
    { key: 'opaque-id', contentType: 'application/pdf' },
    { client: signingClient }
);
const signedPutUrl = new URL(signedPut.url);
assert.equal(
    signedPutUrl.hostname,
    'private-bucket.1234567890abcdef1234567890abcdef.r2.cloudflarestorage.com'
);
assert.equal(signedPutUrl.searchParams.get('X-Amz-Expires'), String(signedPut.expiresIn));
const signedPutHeaders = signedPutUrl.searchParams
    .get('X-Amz-SignedHeaders')
    .split(';')
    .filter((header) => header !== 'host')
    .sort();
assert.deepEqual(
    Object.keys(signedPut.headers).map((header) => header.toLowerCase()).sort(),
    signedPutHeaders
);
assert.equal(signedPut.headers['Content-Type'], 'application/pdf');
assert.equal(signedPutUrl.searchParams.get('X-Amz-SignedHeaders').includes('content-length'), false);
const signedGet = await generatePresignedGetUrl(
    { key: 'opaque-id' },
    { client: signingClient }
);
assert.ok(new URL(signedGet.url).searchParams.has('X-Amz-Signature'));
signingClient.destroy();

let putCommand;
let putExpiration;
const put = await generatePresignedPutUrl(
    { key: 'trainers/t1/clients/c1/opaque-id', contentType: 'application/pdf' },
    storageDependencies(
        async () => ({}),
        async (_client, command, options) => {
            putCommand = command;
            putExpiration = options.expiresIn;
            assert.equal(options.signableHeaders.has('content-type'), true);
            return 'https://signed.example/put?signature=secret';
        }
    )
);
assert.ok(putCommand instanceof PutObjectCommand);
assert.equal(putCommand.input.ContentType, 'application/pdf');
assert.equal(putCommand.input.ContentLength, undefined);
assert.equal(putCommand.input.Bucket, 'private-bucket');
assert.equal(putExpiration, 900);
assert.equal(put.expiresIn, 900);
assert.equal(put.headers['Content-Type'], 'application/pdf');
assert.equal(typeof put.expiresAt, 'string');

let getCommand;
const get = await generatePresignedGetUrl(
    { key: 'opaque-id', expiresIn: 120 },
    storageDependencies(
        async () => ({}),
        async (_client, command, options) => {
            getCommand = command;
            assert.equal(options.expiresIn, 120);
            return 'https://signed.example/get?signature=secret';
        }
    )
);
assert.ok(getCommand instanceof GetObjectCommand);
assert.equal(get.expiresIn, 120);

await expectApiError(
    () => generatePresignedGetUrl({ key: 'opaque-id', expiresIn: 3601 }, storageDependencies(async () => ({}))),
    400,
    'Expiration must be an integer between 1 and 3600 seconds'
);
await expectApiError(
    () => generatePresignedGetUrl({ key: 'opaque-id', expiresIn: 0 }, storageDependencies(async () => ({}))),
    400,
    'Expiration must be an integer between 1 and 3600 seconds'
);

let headCommand;
const metadata = await headObject(
    { key: 'opaque-id' },
    storageDependencies(async (command) => {
        headCommand = command;
        return {
            ContentType: 'image/png',
            ContentLength: 42,
            ETag: 'etag-value',
            LastModified: new Date('2026-01-02T00:00:00.000Z'),
            Metadata: { source: 'test' },
        };
    })
);
assert.ok(headCommand instanceof HeadObjectCommand);
assert.deepEqual(metadata, {
    key: 'opaque-id',
    contentType: 'image/png',
    contentLength: 42,
    etag: 'etag-value',
    lastModified: new Date('2026-01-02T00:00:00.000Z'),
    metadata: { source: 'test' },
});
await expectApiError(
    () => headObject({ key: 'missing' }, storageDependencies(async () => {
        const error = new Error('private provider detail');
        error.name = 'NotFound';
        throw error;
    })),
    404,
    'R2 object not found'
);

let deleteCommand;
const deleted = await deleteObject(
    { key: 'opaque-id' },
    storageDependencies(async (command) => {
        deleteCommand = command;
        return {};
    })
);
assert.ok(deleteCommand instanceof DeleteObjectCommand);
assert.deepEqual(deleted, { key: 'opaque-id', deleted: true });

const allDeleted = await deleteObjects(
    { keys: ['one', 'two'] },
    storageDependencies(async (command) => {
        assert.ok(command instanceof DeleteObjectsCommand);
        assert.equal(command.input.Delete.Quiet, false);
        return { Deleted: [{ Key: 'one' }, { Key: 'two' }] };
    })
);
assert.deepEqual(allDeleted, {
    complete: true,
    deleted: 2,
    failed: 0,
    objects: [{ key: 'one', deleted: true }, { key: 'two', deleted: true }],
});
const maxBatch = await deleteObjects(
    { keys: Array.from({ length: 1000 }, (_, index) => `key-${index}`) },
    storageDependencies(async (command) => ({
        Deleted: command.input.Delete.Objects.map(({ Key }) => ({ Key })),
    }))
);
assert.equal(maxBatch.complete, true);
assert.equal(maxBatch.deleted, 1000);

const partial = await deleteObjects(
    { keys: ['one', 'two', 'three'] },
    storageDependencies(async () => ({
        Deleted: [{ Key: 'one' }],
        Errors: [{ Key: 'two', Code: 'InternalError', Message: 'secret provider detail' }],
    }))
);
assert.equal(partial.complete, false);
assert.equal(partial.deleted, 1);
assert.equal(partial.failed, 2);
assert.deepEqual(partial.objects[1], {
    key: 'two',
    deleted: false,
    outcome: 'unconfirmed',
    code: 'InternalError',
    message: 'R2 reported a deletion error; object state is unconfirmed',
});
assert.deepEqual(partial.objects[2], {
    key: 'three',
    deleted: false,
    outcome: 'unconfirmed',
    code: 'R2_RESULT_UNCONFIRMED',
    message: 'R2 did not confirm whether the object was deleted',
});
assert.equal(JSON.stringify(partial).includes('secret provider detail'), false);

let retryCalls = 0;
const retryDependencies = storageDependencies(async () => {
    retryCalls += 1;
    return retryCalls === 1
        ? { Errors: [{ Key: 'retry-key', Code: 'InternalError' }] }
        : { Deleted: [{ Key: 'retry-key' }] };
});
const firstAttempt = await deleteObjects({ keys: ['retry-key'] }, retryDependencies);
assert.equal(firstAttempt.complete, false);
assert.equal(retryCalls, 1);
const retryAttempt = await deleteObjects({ keys: ['retry-key'] }, retryDependencies);
assert.equal(retryAttempt.complete, true);
assert.deepEqual(retryAttempt.objects, [{ key: 'retry-key', deleted: true }]);
assert.equal(retryCalls, 2);

const unconfirmed = await deleteObjects(
    { keys: ['one'] },
    storageDependencies(async () => ({ Deleted: [] }))
);
assert.equal(unconfirmed.complete, false);
assert.deepEqual(unconfirmed.objects[0], {
    key: 'one',
    deleted: false,
    outcome: 'unconfirmed',
    code: 'R2_RESULT_UNCONFIRMED',
    message: 'R2 did not confirm whether the object was deleted',
});

for (const key of ['', '/leading', 'a/../b', 'a\\b', 'a//b', 'bad\nkey', 'k'.repeat(1025)]) {
    await expectApiError(
        () => generatePresignedGetUrl({ key }, storageDependencies(async () => ({}))),
        400,
        'Invalid R2 object key'
    );
}
await expectApiError(
    () => generatePresignedPutUrl({ key: 'one', contentType: 'text/plain; charset=utf-8' }, storageDependencies(async () => ({}))),
    400,
    'Invalid content type'
);
await expectApiError(
    () => deleteObjects({ keys: [] }, storageDependencies(async () => ({}))),
    400,
    'Object keys must contain between 1 and 1000 keys'
);
await expectApiError(
    () => deleteObjects({ keys: Array.from({ length: 1001 }, (_, index) => `key-${index}`) }, storageDependencies(async () => ({}))),
    400,
    'Object keys must contain between 1 and 1000 keys'
);
await expectApiError(
    () => deleteObjects({ keys: ['same', 'same'] }, storageDependencies(async () => ({}))),
    400,
    'Object keys must be unique'
);

await expectApiError(
    () => deleteObject({ key: 'opaque-id' }, storageDependencies(async () => {
        const error = new Error('secret provider detail');
        error.name = 'AccessDenied';
        throw error;
    })),
    503,
    'R2 storage authentication failed'
);
await expectApiError(
    () => generatePresignedGetUrl({ key: 'opaque-id' }, storageDependencies(async () => ({}), async () => {
        throw new Error('secret provider detail');
    })),
    502,
    'R2 presigning failed'
);

console.log('R2 storage tests passed');

