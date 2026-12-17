import {
    CopyObjectCommand,
    HeadObjectCommand,
    PutObjectCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

/**
 * Provider-safe error summary (no credentials, no signed headers).
 *
 * @param {unknown} error
 */
export const describeProviderError = (error) => {
    const err = /** @type {any} */ (error);
    return {
        name: err?.name ?? null,
        httpStatusCode: err?.$metadata?.httpStatusCode ?? null,
        code: err?.Code ?? err?.code ?? null,
    };
};

/**
 * Mirrors `generatePresignedStagingPutUrl` signing for a namespaced staging key.
 */
export const presignConditionalStagingPut = async ({
    client,
    bucketName,
    key,
    uploadAttemptId,
    contentType,
    expiresIn = 300,
}) => {
    const metadataHeader = 'x-amz-meta-upload-attempt-id';
    const headers = {
        'Content-Type': contentType,
        'If-None-Match': '*',
        'x-amz-meta-upload-attempt-id': uploadAttemptId,
    };
    const url = await getSignedUrl(
        client,
        new PutObjectCommand({
            Bucket: bucketName,
            Key: key,
            ContentType: contentType,
            IfNoneMatch: '*',
            Metadata: { 'upload-attempt-id': uploadAttemptId },
        }),
        {
            expiresIn,
            signableHeaders: new Set(['content-type', 'if-none-match', metadataHeader]),
            unhoistableHeaders: new Set(['if-none-match', metadataHeader]),
        }
    );
    return { url, headers, expiresIn };
};

/**
 * @param {string} url presigned URL — never log
 * @param {Record<string, string>} headers
 * @param {Uint8Array | string} body
 */
export const executePresignedPut = async (url, headers, body) => {
    const response = await fetch(url, { method: 'PUT', headers, body });
    return {
        ok: response.ok,
        status: response.status,
        statusText: response.statusText,
    };
};

export const headObjectHarness = async ({ client, bucketName, key }) => {
    const result = await client.send(new HeadObjectCommand({ Bucket: bucketName, Key: key }));
    return {
        key,
        contentType: result.ContentType ?? null,
        contentLength: result.ContentLength ?? null,
        etag: result.ETag ?? null,
        metadata: result.Metadata ?? {},
    };
};

/**
 * Mirrors application `copyObjectForPromotion` SDK wiring including destination condition middleware.
 */
export const copyWithDestinationCondition = async ({
    client,
    bucketName,
    sourceKey,
    destinationKey,
    sourceEtag,
    contentType,
    metadata,
}) => {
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
};

export const putTombstoneHarness = async ({
    client,
    bucketName,
    key,
    deletionOperationId,
    promotionOperationId,
    uploadAttemptId = null,
}) => {
    await client.send(
        new PutObjectCommand({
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
        })
    );
    return { written: true };
};

export const putPromotionObjectDirect = async ({
    client,
    bucketName,
    key,
    body,
    contentType,
    metadata,
}) => {
    await client.send(
        new PutObjectCommand({
            Bucket: bucketName,
            Key: key,
            Body: body,
            ContentType: contentType,
            Metadata: metadata,
        })
    );
};