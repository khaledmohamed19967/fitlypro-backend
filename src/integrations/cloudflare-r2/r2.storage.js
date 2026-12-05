import {
    DeleteObjectCommand,
    DeleteObjectsCommand,
    GetObjectCommand,
    HeadObjectCommand,
    PutObjectCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import config from '../../config/index.js';
import { ApiError } from '../../utils/ApiError.js';
import { getR2BucketName, getR2Client } from './r2.client.js';

const MAX_S3_KEY_BYTES = 1024;
const MAX_R2_BATCH_SIZE = 1000;
const MAX_PRESIGNED_EXPIRATION_SECONDS = 604800;

const assertKey = (key) => {
    if (
        typeof key !== 'string' ||
        key.length === 0 ||
        Buffer.byteLength(key, 'utf8') > MAX_S3_KEY_BYTES ||
        key.startsWith('/') ||
        key.includes('\\') ||
        key.includes('//') ||
        /[\u0000-\u001f\u007f]/.test(key) ||
        key.split('/').some((segment) => segment === '.' || segment === '..')
    ) {
        throw new ApiError(400, 'Invalid R2 object key');
    }
    return key;
};

const assertContentType = (contentType) => {
    if (
        typeof contentType !== 'string' ||
        contentType.length > 255 ||
        !/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i.test(contentType)
    ) {
        throw new ApiError(400, 'Invalid content type');
    }
    return contentType;
};

const resolveExpiration = (expiresIn) => {
    const maxExpiresIn = Math.min(
        config.r2.presignedUrlMaxExpiresIn || 3600,
        MAX_PRESIGNED_EXPIRATION_SECONDS
    );
    const resolved = expiresIn ?? Math.min(
        config.r2.presignedUrlExpiresIn || 900,
        maxExpiresIn
    );
    if (!Number.isSafeInteger(resolved) || resolved < 1 || resolved > maxExpiresIn) {
        throw new ApiError(400, `Expiration must be an integer between 1 and ${maxExpiresIn} seconds`);
    }
    return resolved;
};

const mapProviderError = (error, operation) => {
    if (error instanceof ApiError) return error;

    const name = String(error?.name || '');
    const statusCode = Number(error?.$metadata?.httpStatusCode);
    if (statusCode === 404 || ['NotFound', 'NoSuchKey'].includes(name)) {
        return new ApiError(404, 'R2 object not found');
    }
    if (['InvalidAccessKeyId', 'SignatureDoesNotMatch', 'AccessDenied'].includes(name) || statusCode === 403) {
        return new ApiError(503, 'R2 storage authentication failed');
    }
    return new ApiError(502, `R2 ${operation} failed`);
};

const getStorageDependencies = (dependencies = {}) => ({
    client: dependencies.client || getR2Client(),
    bucketName: getR2BucketName(),
    signUrl: dependencies.signUrl || getSignedUrl,
});

const generatePresignedPutUrl = async (
    { key, contentType, expiresIn } = {},
    dependencies = {}
) => {
    assertKey(key);
    assertContentType(contentType);
    const expiration = resolveExpiration(expiresIn);

    try {
        const { client, bucketName, signUrl } = getStorageDependencies(dependencies);
        const url = await signUrl(
            client,
            new PutObjectCommand({ Bucket: bucketName, Key: key, ContentType: contentType }),
            {
                expiresIn: expiration,
                signableHeaders: new Set(['content-type']),
            }
        );
        return {
            url,
            expiresIn: expiration,
            expiresAt: new Date(Date.now() + expiration * 1000).toISOString(),
            headers: { 'Content-Type': contentType },
        };
    } catch (error) {
        throw mapProviderError(error, 'presigning');
    }
};

const generatePresignedGetUrl = async ({ key, expiresIn } = {}, dependencies = {}) => {
    assertKey(key);
    const expiration = resolveExpiration(expiresIn);

    try {
        const { client, bucketName, signUrl } = getStorageDependencies(dependencies);
        const url = await signUrl(
            client,
            new GetObjectCommand({ Bucket: bucketName, Key: key }),
            { expiresIn: expiration }
        );
        return {
            url,
            expiresIn: expiration,
            expiresAt: new Date(Date.now() + expiration * 1000).toISOString(),
        };
    } catch (error) {
        throw mapProviderError(error, 'presigning');
    }
};

const headObject = async ({ key } = {}, dependencies = {}) => {
    assertKey(key);
    try {
        const { client, bucketName } = getStorageDependencies(dependencies);
        const result = await client.send(new HeadObjectCommand({ Bucket: bucketName, Key: key }));
        return {
            key,
            contentType: result.ContentType ?? null,
            contentLength: result.ContentLength ?? null,
            etag: result.ETag ?? null,
            lastModified: result.LastModified ?? null,
            metadata: result.Metadata ?? {},
        };
    } catch (error) {
        throw mapProviderError(error, 'object inspection');
    }
};

const deleteObject = async ({ key } = {}, dependencies = {}) => {
    assertKey(key);
    try {
        const { client, bucketName } = getStorageDependencies(dependencies);
        await client.send(new DeleteObjectCommand({ Bucket: bucketName, Key: key }));
        return { key, deleted: true };
    } catch (error) {
        throw mapProviderError(error, 'object deletion');
    }
};

const deleteObjects = async ({ keys } = {}, dependencies = {}) => {
    if (
        !Array.isArray(keys) ||
        keys.length === 0 ||
        keys.length > MAX_R2_BATCH_SIZE
    ) {
        throw new ApiError(400, 'Object keys must contain between 1 and 1000 keys');
    }
    keys.forEach(assertKey);
    if (new Set(keys).size !== keys.length) {
        throw new ApiError(400, 'Object keys must be unique');
    }

    try {
        const { client, bucketName } = getStorageDependencies(dependencies);
        const result = await client.send(
            new DeleteObjectsCommand({
                Bucket: bucketName,
                Delete: {
                    Objects: keys.map((Key) => ({ Key })),
                    Quiet: false,
                },
            })
        );
        const failedByKey = new Map(
            (result.Errors ?? []).map((item) => [item.Key, item])
        );
        const deletedKeys = new Set((result.Deleted ?? []).map((item) => item.Key));
        const objects = keys.map((key) => {
            const failure = failedByKey.get(key);
            if (failure) {
                const code = /^[A-Za-z0-9_-]{1,64}$/.test(String(failure.Code || ''))
                    ? failure.Code
                    : 'R2_DELETE_FAILED';
                return {
                    key,
                    deleted: false,
                    outcome: 'unconfirmed',
                    code,
                    message: 'R2 reported a deletion error; object state is unconfirmed',
                };
            }
            if (deletedKeys.has(key)) return { key, deleted: true };
            return {
                key,
                deleted: false,
                outcome: 'unconfirmed',
                code: 'R2_RESULT_UNCONFIRMED',
                message: 'R2 did not confirm whether the object was deleted',
            };
        });
        const deleted = objects.filter((item) => item.deleted).length;
        const failed = objects.length - deleted;
        return {
            complete: failed === 0,
            deleted,
            failed,
            objects,
        };
    } catch (error) {
        throw mapProviderError(error, 'batch object deletion');
    }
};

export {
    generatePresignedPutUrl,
    generatePresignedGetUrl,
    headObject,
    deleteObject,
    deleteObjects,
};

export default {
    generatePresignedPutUrl,
    generatePresignedGetUrl,
    headObject,
    deleteObject,
    deleteObjects,
};

