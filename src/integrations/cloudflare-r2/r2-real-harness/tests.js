import { randomUUID } from 'node:crypto';
import { PutObjectCommand } from '@aws-sdk/client-s3';
import {
    copyWithDestinationCondition,
    describeProviderError,
    executePresignedPut,
    headObjectHarness,
    presignConditionalStagingPut,
    putPromotionObjectDirect,
    putTombstoneHarness,
} from './operations.js';

const TRAINER_ID = 'aaaaaaaaaaaaaaaaaaaaaaaa';
const CLIENT_ID = 'bbbbbbbbbbbbbbbbbbbbbbbb';
const FILE_ID = 'cccccccccccccccccccccccc';

const ids = () => ({
    uploadAttemptId: randomUUID(),
    promotionOperationId: randomUUID(),
    deletionOperationId: randomUUID(),
});

const stagingSuffix = (uploadAttemptId) =>
    `client-file-staging/${TRAINER_ID}/${CLIENT_ID}/${uploadAttemptId}`;

const promotionSuffix = (fileId, promotionOperationId) =>
    `client-files/${TRAINER_ID}/${CLIENT_ID}/${fileId}/${promotionOperationId}`;

/**
 * @param {import('./context.js').HarnessContext} ctx
 */
export const test1ConditionalStagingPut = async (ctx) => {
    const { uploadAttemptId } = ids();
    const key = ctx.registry.key(stagingSuffix(uploadAttemptId));
    ctx.registry.track(key, 'staging');
    const contentType = 'text/plain';
    const body = 'architecture-test-staging-v1';
    const { url, headers, expiresIn } = await presignConditionalStagingPut({
        client: ctx.client,
        bucketName: ctx.bucketName,
        key,
        uploadAttemptId,
        contentType,
        expiresIn: 300,
    });
    void expiresIn;
    const first = await executePresignedPut(url, headers, body);
    const second = await executePresignedPut(url, headers, body);
    const head = await headObjectHarness({ client: ctx.client, bucketName: ctx.bucketName, key });
    return {
        name: 'conditional_staging_put',
        firstPutStatus: first.status,
        secondPutStatus: second.status,
        head: {
            contentType: head.contentType,
            contentLength: head.contentLength,
            etag: head.etag,
            uploadAttemptId: head.metadata['upload-attempt-id'] ?? null,
        },
        pass:
            first.ok &&
            !second.ok &&
            head.contentLength === Buffer.byteLength(body) &&
            head.metadata['upload-attempt-id'] === uploadAttemptId,
    };
};

/**
 * @param {import('./context.js').HarnessContext} ctx
 */
export const test2SourceEtagConditionalCopy = async (ctx) => {
    const { uploadAttemptId, promotionOperationId } = ids();
    const stagingKey = ctx.registry.key(stagingSuffix(uploadAttemptId));
    const destKey = ctx.registry.key(promotionSuffix(FILE_ID, promotionOperationId));
    ctx.registry.track(stagingKey, 'staging');
    ctx.registry.track(destKey, 'promotion');
    const body = 'promotion-source-bytes';
    await ctx.client.send(
        new PutObjectCommand({
            Bucket: ctx.bucketName,
            Key: stagingKey,
            Body: body,
            ContentType: 'text/plain',
            Metadata: { 'upload-attempt-id': uploadAttemptId },
        })
    );
    const sourceHead = await headObjectHarness({
        client: ctx.client,
        bucketName: ctx.bucketName,
        key: stagingKey,
    });
    const metadata = {
        'object-type': 'promoted-file',
        'upload-attempt-id': uploadAttemptId,
        'promotion-operation-id': promotionOperationId,
        'file-id': FILE_ID,
    };
    await copyWithDestinationCondition({
        client: ctx.client,
        bucketName: ctx.bucketName,
        sourceKey: stagingKey,
        destinationKey: destKey,
        sourceEtag: sourceHead.etag,
        contentType: 'text/plain',
        metadata,
    });
    const destHead = await headObjectHarness({
        client: ctx.client,
        bucketName: ctx.bucketName,
        key: destKey,
    });
    let staleError = null;
    try {
        await copyWithDestinationCondition({
            client: ctx.client,
            bucketName: ctx.bucketName,
            sourceKey: stagingKey,
            destinationKey: ctx.registry.key(promotionSuffix(FILE_ID, randomUUID())),
            sourceEtag: '"stale-etag"',
            contentType: 'text/plain',
            metadata,
        });
    } catch (error) {
        staleError = describeProviderError(error);
    }
    return {
        name: 'source_etag_conditional_copy',
        sourceEtag: sourceHead.etag,
        destinationMetadata: destHead.metadata,
        destinationContentLength: destHead.contentLength,
        staleSourceRejected: Boolean(staleError),
        staleSourceError: staleError,
        pass:
            destHead.metadata['object-type'] === 'promoted-file' &&
            destHead.metadata['promotion-operation-id'] === promotionOperationId &&
            staleError != null,
    };
};

/**
 * @param {import('./context.js').HarnessContext} ctx
 */
export const test3DestinationCondition = async (ctx) => {
    const { uploadAttemptId, promotionOperationId } = ids();
    const stagingKey = ctx.registry.key(stagingSuffix(uploadAttemptId));
    const destKey = ctx.registry.key(promotionSuffix(FILE_ID, promotionOperationId));
    ctx.registry.track(stagingKey, 'staging');
    ctx.registry.track(destKey, 'promotion');
    await putPromotionObjectDirect({
        client: ctx.client,
        bucketName: ctx.bucketName,
        key: stagingKey,
        body: 'dest-condition-source',
        contentType: 'text/plain',
        metadata: { 'upload-attempt-id': uploadAttemptId },
    });
    const sourceHead = await headObjectHarness({
        client: ctx.client,
        bucketName: ctx.bucketName,
        key: stagingKey,
    });
    const metadata = {
        'object-type': 'promoted-file',
        'upload-attempt-id': uploadAttemptId,
        'promotion-operation-id': promotionOperationId,
        'file-id': FILE_ID,
    };
    await copyWithDestinationCondition({
        client: ctx.client,
        bucketName: ctx.bucketName,
        sourceKey: stagingKey,
        destinationKey: destKey,
        sourceEtag: sourceHead.etag,
        contentType: 'text/plain',
        metadata,
    });
    const beforeSecond = await headObjectHarness({
        client: ctx.client,
        bucketName: ctx.bucketName,
        key: destKey,
    });
    let secondError = null;
    try {
        await copyWithDestinationCondition({
            client: ctx.client,
            bucketName: ctx.bucketName,
            sourceKey: stagingKey,
            destinationKey: destKey,
            sourceEtag: sourceHead.etag,
            contentType: 'text/plain',
            metadata,
        });
    } catch (error) {
        secondError = describeProviderError(error);
    }
    const afterSecond = await headObjectHarness({
        client: ctx.client,
        bucketName: ctx.bucketName,
        key: destKey,
    });
    return {
        name: 'destination_condition',
        firstCopyEtag: beforeSecond.etag,
        secondCopyRejected: Boolean(secondError),
        secondCopyError: secondError,
        metadataUnchanged:
            afterSecond.metadata['promotion-operation-id'] ===
                beforeSecond.metadata['promotion-operation-id'] &&
            afterSecond.etag === beforeSecond.etag,
        pass: Boolean(secondError) && afterSecond.etag === beforeSecond.etag,
    };
};

/**
 * @param {import('./context.js').HarnessContext} ctx
 */
export const test4TombstoneMetadata = async (ctx) => {
    const { uploadAttemptId, promotionOperationId, deletionOperationId } = ids();
    const destKey = ctx.registry.key(promotionSuffix(FILE_ID, promotionOperationId));
    ctx.registry.track(destKey, 'tombstone');
    await putPromotionObjectDirect({
        client: ctx.client,
        bucketName: ctx.bucketName,
        key: destKey,
        body: 'will-be-tombstoned',
        contentType: 'text/plain',
        metadata: {
            'object-type': 'promoted-file',
            'upload-attempt-id': uploadAttemptId,
            'promotion-operation-id': promotionOperationId,
            'file-id': FILE_ID,
        },
    });
    await putTombstoneHarness({
        client: ctx.client,
        bucketName: ctx.bucketName,
        key: destKey,
        deletionOperationId,
        promotionOperationId,
        uploadAttemptId,
    });
    const head = await headObjectHarness({
        client: ctx.client,
        bucketName: ctx.bucketName,
        key: destKey,
    });
    return {
        name: 'tombstone_metadata',
        contentLength: head.contentLength,
        metadata: head.metadata,
        pass:
            head.contentLength === 0 &&
            head.metadata['object-type'] === 'deletion-tombstone' &&
            head.metadata['deletion-operation-id'] === deletionOperationId &&
            head.metadata['promotion-operation-id'] === promotionOperationId,
    };
};

/**
 * @param {import('./context.js').HarnessContext} ctx
 */
export const test5OrderingA = async (ctx) => {
    const { uploadAttemptId, promotionOperationId, deletionOperationId } = ids();
    const stagingKey = ctx.registry.key(stagingSuffix(uploadAttemptId));
    const destKey = ctx.registry.key(promotionSuffix(FILE_ID, promotionOperationId));
    ctx.registry.track(stagingKey, 'staging');
    ctx.registry.track(destKey, 'tombstone');
    await putPromotionObjectDirect({
        client: ctx.client,
        bucketName: ctx.bucketName,
        key: stagingKey,
        body: 'order-a-source',
        contentType: 'text/plain',
        metadata: { 'upload-attempt-id': uploadAttemptId },
    });
    const sourceHead = await headObjectHarness({
        client: ctx.client,
        bucketName: ctx.bucketName,
        key: stagingKey,
    });
    await copyWithDestinationCondition({
        client: ctx.client,
        bucketName: ctx.bucketName,
        sourceKey: stagingKey,
        destinationKey: destKey,
        sourceEtag: sourceHead.etag,
        contentType: 'text/plain',
        metadata: {
            'object-type': 'promoted-file',
            'upload-attempt-id': uploadAttemptId,
            'promotion-operation-id': promotionOperationId,
            'file-id': FILE_ID,
        },
    });
    await putTombstoneHarness({
        client: ctx.client,
        bucketName: ctx.bucketName,
        key: destKey,
        deletionOperationId,
        promotionOperationId,
        uploadAttemptId,
    });
    const head = await headObjectHarness({
        client: ctx.client,
        bucketName: ctx.bucketName,
        key: destKey,
    });
    return {
        name: 'sequential_ordering_a_copy_then_tombstone',
        metadata: head.metadata,
        contentLength: head.contentLength,
        pass:
            head.contentLength === 0 &&
            head.metadata['object-type'] === 'deletion-tombstone',
    };
};

/**
 * @param {import('./context.js').HarnessContext} ctx
 */
export const test5OrderingB = async (ctx) => {
    const { uploadAttemptId, promotionOperationId, deletionOperationId } = ids();
    const stagingKey = ctx.registry.key(stagingSuffix(uploadAttemptId));
    const destKey = ctx.registry.key(promotionSuffix(FILE_ID, promotionOperationId));
    ctx.registry.track(stagingKey, 'staging');
    ctx.registry.track(destKey, 'tombstone');
    await putPromotionObjectDirect({
        client: ctx.client,
        bucketName: ctx.bucketName,
        key: stagingKey,
        body: 'order-b-source',
        contentType: 'text/plain',
        metadata: { 'upload-attempt-id': uploadAttemptId },
    });
    const sourceHead = await headObjectHarness({
        client: ctx.client,
        bucketName: ctx.bucketName,
        key: stagingKey,
    });
    await putTombstoneHarness({
        client: ctx.client,
        bucketName: ctx.bucketName,
        key: destKey,
        deletionOperationId,
        promotionOperationId,
        uploadAttemptId,
    });
    let copyError = null;
    try {
        await copyWithDestinationCondition({
            client: ctx.client,
            bucketName: ctx.bucketName,
            sourceKey: stagingKey,
            destinationKey: destKey,
            sourceEtag: sourceHead.etag,
            contentType: 'text/plain',
            metadata: {
                'object-type': 'promoted-file',
                'upload-attempt-id': uploadAttemptId,
                'promotion-operation-id': promotionOperationId,
                'file-id': FILE_ID,
            },
        });
    } catch (error) {
        copyError = describeProviderError(error);
    }
    const head = await headObjectHarness({
        client: ctx.client,
        bucketName: ctx.bucketName,
        key: destKey,
    });
    return {
        name: 'sequential_ordering_b_tombstone_then_copy',
        copyRejected: Boolean(copyError),
        copyError,
        metadata: head.metadata,
        pass:
            Boolean(copyError) &&
            head.metadata['object-type'] === 'deletion-tombstone',
    };
};

/**
 * Genuine provider-delayed race — not provable without provider in-flight visibility.
 *
 * @param {import('./context.js').HarnessContext} ctx
 */
export const testGenuineDelayedProviderRace = async (ctx) => {
    const { uploadAttemptId, promotionOperationId } = ids();
    const stagingKey = ctx.registry.key(stagingSuffix(uploadAttemptId));
    const destKey = ctx.registry.key(promotionSuffix(FILE_ID, promotionOperationId));
    ctx.registry.track(stagingKey, 'staging');
    ctx.registry.track(destKey, 'tombstone', { retain: true });

    await putPromotionObjectDirect({
        client: ctx.client,
        bucketName: ctx.bucketName,
        key: stagingKey,
        body: 'race-source',
        contentType: 'text/plain',
        metadata: { 'upload-attempt-id': uploadAttemptId },
    });
    const sourceHead = await headObjectHarness({
        client: ctx.client,
        bucketName: ctx.bucketName,
        key: stagingKey,
    });

    const copyPromise = copyWithDestinationCondition({
        client: ctx.client,
        bucketName: ctx.bucketName,
        sourceKey: stagingKey,
        destinationKey: destKey,
        sourceEtag: sourceHead.etag,
        contentType: 'text/plain',
        metadata: {
            'object-type': 'promoted-file',
            'upload-attempt-id': uploadAttemptId,
            'promotion-operation-id': promotionOperationId,
            'file-id': FILE_ID,
        },
    });
    await putTombstoneHarness({
        client: ctx.client,
        bucketName: ctx.bucketName,
        key: destKey,
        deletionOperationId: randomUUID(),
        promotionOperationId,
        uploadAttemptId,
    });
    let copyOutcome = 'unknown';
    try {
        await copyPromise;
        copyOutcome = 'copy_succeeded_after_tombstone';
    } catch (error) {
        copyOutcome = `copy_failed:${describeProviderError(error).httpStatusCode ?? 'no_status'}`;
    }
    const finalHead = await headObjectHarness({
        client: ctx.client,
        bucketName: ctx.bucketName,
        key: destKey,
    });

    return {
        name: 'genuine_delayed_provider_race',
        status: 'NOT_VERIFIED',
        reason:
            'Cloudflare R2 exposes no API to prove a CopyObject is still uncommitted at the provider while another write proceeds. Overlapping client requests only show eventual HEAD state; they do not prove an in-flight copy lost to a tombstone or vice versa.',
        observation: {
            copyOutcome,
            finalObjectType: finalHead.metadata['object-type'] ?? null,
            finalContentLength: finalHead.contentLength,
        },
        recommendation:
            'Treat delayed-copy versus tombstone ordering as a production deployment gate. Use this harness sequential ordering results plus Cloudflare support or controlled production canary traffic with explicit HEAD auditing. Do not use a local proxy that delays HTTP responses after R2 commit as proof.',
        pass: false,
        deploymentGate: true,
    };
};

/**
 * @param {import('./context.js').HarnessContext} ctx
 */
export const runAllArchitectureTests = async (ctx) => {
    const results = [];
    results.push(await test1ConditionalStagingPut(ctx));
    results.push(await test2SourceEtagConditionalCopy(ctx));
    results.push(await test3DestinationCondition(ctx));
    results.push(await test4TombstoneMetadata(ctx));
    results.push(await test5OrderingA(ctx));
    results.push(await test5OrderingB(ctx));
    results.push(await testGenuineDelayedProviderRace(ctx));
    return results;
};