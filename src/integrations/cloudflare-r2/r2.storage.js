import {
    DeleteObjectCommand,
    DeleteObjectsCommand,
    GetObjectCommand,
    HeadObjectCommand,
    CopyObjectCommand,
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
    if (statusCode === 412 || ['PreconditionFailed', 'ConditionalRequestConflict'].includes(name)) {
        const mapped = new ApiError(409, 'R2 conditional operation was not accepted');
        mapped.r2Outcome = 'precondition_failed';
        mapped.r2Operation = operation;
        return mapped;
    }
    if (statusCode === 404 || ['NotFound', 'NoSuchKey'].includes(name)) {
        return new ApiError(404, 'R2 object not found');
    }
    if (['InvalidAccessKeyId', 'SignatureDoesNotMatch', 'AccessDenied'].includes(name) || statusCode === 403) {
        return new ApiError(503, 'R2 storage authentication failed');
    }
    const mapped = new ApiError(502, `R2 ${operation} failed`);
    mapped.r2Outcome = statusCode >= 500 || !statusCode ? 'unknown' : 'failed';
    mapped.r2Operation = operation;
    return mapped;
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

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const assertScopedId = (value, name) => {
    if (typeof value !== 'string' || !UUID_PATTERN.test(value)) {
        throw new ApiError(400, `Invalid ${name}`);
    }
};
const assertPermanentOperationKey = (key, promotionOperationId) => {
    const match = /^client-files\/([a-f0-9]{24})\/([a-f0-9]{24})\/([a-f0-9]{24})\/([0-9a-f-]{36})$/i.exec(key);
    if (!match || match[4].toLowerCase() !== promotionOperationId.toLowerCase()) {
        throw new ApiError(400, 'Invalid permanent promotion key');
    }
    return match;
};

const signConditionalPutUrl = async (
    { key, uploadAttemptId, contentType, expiresIn } = {},
    dependencies = {}
) => {
    assertKey(key);
    assertScopedId(uploadAttemptId, 'upload attempt ID');
    assertContentType(contentType);
    const expiration = resolveExpiration(expiresIn);
    const metadataHeader = 'x-amz-meta-upload-attempt-id';
    const headers = {
        'Content-Type': contentType,
        'If-None-Match': '*',
        'x-amz-meta-upload-attempt-id': uploadAttemptId,
    };
    try {
        const { client, bucketName, signUrl } = getStorageDependencies(dependencies);
        const url = await signUrl(
            client,
            new PutObjectCommand({
                Bucket: bucketName,
                Key: key,
                ContentType: contentType,
                IfNoneMatch: '*',
                Metadata: { 'upload-attempt-id': uploadAttemptId },
            }),
            {
                expiresIn: expiration,
                signableHeaders: new Set(['content-type', 'if-none-match', metadataHeader]),
                unhoistableHeaders: new Set(['if-none-match', metadataHeader]),
            }
        );
        const signedHeaderNames = new URL(url).searchParams
            .get('X-Amz-SignedHeaders')
            ?.split(';')
            .filter((header) => header && header !== 'host')
            .sort();
        const requiredHeaderNames = Object.keys(headers).map((header) => header.toLowerCase()).sort();
        if (!signedHeaderNames || JSON.stringify(signedHeaderNames) !== JSON.stringify(requiredHeaderNames)) {
            throw new ApiError(502, 'R2 staging presigning did not sign exactly the required headers');
        }
        return {
            url,
            expiresIn: expiration,
            expiresAt: new Date(Date.now() + expiration * 1000).toISOString(),
            headers,
        };
    } catch (error) {
        throw mapProviderError(error, 'presigning');
    }
};

const generatePresignedStagingPutUrl = async (
    { trainerId, clientId, uploadAttemptId, contentType, expiresIn } = {},
    dependencies = {}
) => {
    assertScopedId(uploadAttemptId, 'upload attempt ID');
    if (typeof trainerId !== 'string' || !/^[a-f0-9]{24}$/i.test(trainerId)) throw new ApiError(400, 'Invalid trainer ID');
    if (typeof clientId !== 'string' || !/^[a-f0-9]{24}$/i.test(clientId)) throw new ApiError(400, 'Invalid client ID');
    const key = `client-file-staging/${trainerId}/${clientId}/${uploadAttemptId}`;
    return signConditionalPutUrl(
        { key, uploadAttemptId, contentType, expiresIn },
        dependencies
    );
};

const generatePresignedAvatarPutUrl = async (
    { key, uploadId, contentType, expiresIn } = {},
    dependencies = {}
) => {
    assertKey(key);
    if (!key.startsWith('profile-avatars/')) {
        throw new ApiError(400, 'Invalid avatar object key namespace');
    }
    return signConditionalPutUrl(
        { key, uploadAttemptId: uploadId, contentType, expiresIn },
        dependencies
    );
};

const generatePresignedBodyPhotoPutUrl = async (
    { key, uploadId, contentType, expiresIn } = {},
    dependencies = {}
) => {
    assertKey(key);
    if (!key.startsWith('prospect-body-photos/')) {
        throw new ApiError(400, 'Invalid body photo object key namespace');
    }
    return signConditionalPutUrl(
        { key, uploadAttemptId: uploadId, contentType, expiresIn },
        dependencies
    );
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

const bodyToBuffer = async (body) => {
    if (!body) return Buffer.alloc(0);
    if (Buffer.isBuffer(body)) return body;
    if (body instanceof Uint8Array) return Buffer.from(body);
    if (typeof body.transformToByteArray === 'function') {
        const arr = await body.transformToByteArray();
        return Buffer.from(arr);
    }
    if (typeof body[Symbol.asyncIterator] === 'function') {
        const chunks = [];
        for await (const chunk of body) {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
        return Buffer.concat(chunks);
    }
    return Buffer.alloc(0);
};

const getObjectBytes = async ({ key, start = 0, end = 15 } = {}, dependencies = {}) => {
    assertKey(key);
    if (
        !Number.isSafeInteger(start) ||
        !Number.isSafeInteger(end) ||
        start < 0 ||
        end < start
    ) {
        throw new ApiError(400, 'Invalid byte range');
    }
    try {
        const { client, bucketName } = getStorageDependencies(dependencies);
        const result = await client.send(
            new GetObjectCommand({
                Bucket: bucketName,
                Key: key,
                Range: `bytes=${start}-${end}`,
            })
        );
        return await bodyToBuffer(result.Body);
    } catch (error) {
        throw mapProviderError(error, 'object inspection');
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

const copyObjectConditional = async (
    { sourceKey, destinationKey, sourceEtag, contentType, metadata } = {},
    dependencies = {}
) => {
    assertKey(sourceKey);
    assertKey(destinationKey);
    if (typeof sourceEtag !== 'string' || sourceEtag.length === 0) {
        throw new ApiError(400, 'Invalid source ETag');
    }
    assertContentType(contentType);
    try {
        const { client, bucketName } = getStorageDependencies(dependencies);
        const copySource = `/${bucketName}/${sourceKey.split('/').map(encodeURIComponent).join('/')}`;
        const command = new CopyObjectCommand({
            Bucket: bucketName,
            Key: destinationKey,
            CopySource: copySource,
            CopySourceIfMatch: sourceEtag,
            MetadataDirective: 'REPLACE',
            Metadata: metadata,
            ContentType: contentType,
        });
        // This Cloudflare-only condition must be attached before SigV4 signing.
        // The promotion fails closed if the SDK cannot build and sign this header.
        command.middlewareStack.add(
            (next) => async (args) => {
                if (!args.request?.headers) throw new Error('CopyObject request headers unavailable');
                args.request.headers['cf-copy-destination-if-none-match'] = '*';
                return next(args);
            },
            { step: 'build', name: 'r2CopyDestinationIfNoneMatch', priority: 'high' }
        );
        const result = await client.send(command);
        return {
            etag: result.CopyObjectResult?.ETag ?? null,
            lastModified: result.CopyObjectResult?.LastModified ?? null,
        };
    } catch (error) {
        throw mapProviderError(error, 'conditional promotion copy');
    }
};

const copyObjectForPromotion = async ({
    sourceKey,
    destinationKey,
    sourceEtag,
    uploadAttemptId,
    promotionOperationId,
    fileId,
    contentType,
} = {}, dependencies = {}) => {
    assertKey(sourceKey);
    assertKey(destinationKey);
    assertScopedId(uploadAttemptId, 'upload attempt ID');
    assertScopedId(promotionOperationId, 'promotion operation ID');
    if (typeof fileId !== 'string' || !/^[a-f0-9]{24}$/i.test(fileId)) throw new ApiError(400, 'Invalid file ID');
    if (typeof sourceEtag !== 'string' || sourceEtag.length === 0) throw new ApiError(400, 'Invalid source ETag');
    assertContentType(contentType);
    const sourceMatch = /^client-file-staging\/([a-f0-9]{24})\/([a-f0-9]{24})\/([0-9a-f-]{36})$/i.exec(sourceKey);
    const destinationMatch = assertPermanentOperationKey(destinationKey, promotionOperationId);
    if (!sourceMatch || sourceMatch[3].toLowerCase() !== uploadAttemptId.toLowerCase() ||
        sourceMatch[1].toLowerCase() !== destinationMatch[1].toLowerCase() ||
        sourceMatch[2].toLowerCase() !== destinationMatch[2].toLowerCase() ||
        destinationMatch[3].toLowerCase() !== fileId.toLowerCase()) {
        throw new ApiError(400, 'Invalid promotion key scope');
    }
    const expectedMetadata = {
        'object-type': 'promoted-file',
        'upload-attempt-id': uploadAttemptId,
        'promotion-operation-id': promotionOperationId,
        'file-id': fileId,
    };
    return copyObjectConditional(
        {
            sourceKey,
            destinationKey,
            sourceEtag,
            contentType,
            metadata: expectedMetadata,
        },
        dependencies
    );
};

const copyBodyPhotoForPromotion = async ({
    sourceKey,
    destinationKey,
    sourceEtag,
    uploadId,
    promotionOperationId,
    trainerId,
    clientId,
    fileId,
    photoType,
    contentType,
} = {}, dependencies = {}) => {
    assertKey(sourceKey);
    assertKey(destinationKey);
    assertScopedId(uploadId, 'upload ID');
    assertScopedId(promotionOperationId, 'promotion operation ID');
    if (typeof trainerId !== 'string' || !/^[a-f0-9]{24}$/i.test(trainerId)) throw new ApiError(400, 'Invalid trainer ID');
    if (typeof clientId !== 'string' || !/^[a-f0-9]{24}$/i.test(clientId)) throw new ApiError(400, 'Invalid client ID');
    if (typeof fileId !== 'string' || !/^[a-f0-9]{24}$/i.test(fileId)) throw new ApiError(400, 'Invalid file ID');
    if (!['front', 'back', 'leftSide', 'rightSide', 'side'].includes(photoType)) throw new ApiError(400, 'Invalid photo type');
    if (!sourceKey.startsWith('prospect-body-photos/')) {
        throw new ApiError(400, 'Invalid prospect body photo source key');
    }
    const destinationMatch = assertPermanentOperationKey(destinationKey, promotionOperationId);
    if (
        destinationMatch[1].toLowerCase() !== trainerId.toLowerCase() ||
        destinationMatch[2].toLowerCase() !== clientId.toLowerCase() ||
        destinationMatch[3].toLowerCase() !== fileId.toLowerCase()
    ) {
        throw new ApiError(400, 'Invalid permanent ClientFile key scope');
    }
    return copyObjectConditional(
        {
            sourceKey,
            destinationKey,
            sourceEtag,
            contentType,
            metadata: {
                'object-type': 'promoted-file',
                'prospect-body-photo-upload-id': uploadId,
                'promotion-operation-id': promotionOperationId,
                'file-id': fileId,
                'photo-type': photoType,
            },
        },
        dependencies
    );
};

const putDeletionTombstone = async ({ key, deletionOperationId, promotionOperationId, uploadAttemptId = null } = {}, dependencies = {}) => {
    assertKey(key);
    assertScopedId(deletionOperationId, 'deletion operation ID');
    assertScopedId(promotionOperationId, 'promotion operation ID');
    if (uploadAttemptId != null) assertScopedId(uploadAttemptId, 'upload attempt ID');
    assertPermanentOperationKey(key, promotionOperationId);
    try {
        const { client, bucketName } = getStorageDependencies(dependencies);
        await client.send(new PutObjectCommand({
            Bucket: bucketName,
            Key: key,
            Body: '',
            ContentLength: 0,
            ContentType: 'application/octet-stream',
            Metadata: {
                'object-type': 'deletion-tombstone',
                'deletion-operation-id': deletionOperationId,
                'promotion-operation-id': promotionOperationId,
                ...(uploadAttemptId ? { 'upload-attempt-id': uploadAttemptId } : {}),
            },
        }));
        return { written: true };
    } catch (error) {
        throw mapProviderError(error, 'tombstone write');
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
    generatePresignedStagingPutUrl,
    generatePresignedAvatarPutUrl,
    generatePresignedBodyPhotoPutUrl,
    generatePresignedGetUrl,
    headObject,
    getObjectBytes,
    copyObjectForPromotion,
    copyBodyPhotoForPromotion,
    putDeletionTombstone,
    deleteObject,
    deleteObjects,
};

export default {
    generatePresignedPutUrl,
    generatePresignedStagingPutUrl,
    generatePresignedAvatarPutUrl,
    generatePresignedBodyPhotoPutUrl,
    generatePresignedGetUrl,
    headObject,
    getObjectBytes,
    copyObjectForPromotion,
    copyBodyPhotoForPromotion,
    putDeletionTombstone,
    deleteObject,
    deleteObjects,
};

