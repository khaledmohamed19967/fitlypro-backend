import { DeleteObjectCommand, HeadObjectCommand } from '@aws-sdk/client-s3';
import { describeProviderError } from './operations.js';

/**
 * Delete only keys registered for the current run (non-tombstone, non-retained).
 *
 * @param {{ client: import('@aws-sdk/client-s3').S3Client, bucketName: string, registry: import('./registry.js').RunRegistry }} ctx
 */
export const safeCleanupRunObjects = async (ctx) => {
    const { client, bucketName, registry } = ctx;
    const keys = registry.deletableKeys();
    const results = [];

    for (const key of keys) {
        try {
            await client.send(new DeleteObjectCommand({ Bucket: bucketName, Key: key }));
            let absent = false;
            try {
                await client.send(new HeadObjectCommand({ Bucket: bucketName, Key: key }));
            } catch (error) {
                if (error?.$metadata?.httpStatusCode === 404 || error?.name === 'NotFound') {
                    absent = true;
                } else {
                    registry.track(key, registry.keys.get(key)?.kind ?? 'unknown', {
                        retain: true,
                        note: 'cleanup_head_failed',
                    });
                }
            }
            results.push({ key, deleted: absent });
            if (!absent) {
                registry.track(key, registry.keys.get(key)?.kind ?? 'unknown', {
                    retain: true,
                    note: 'still_present_after_delete',
                });
            }
        } catch (error) {
            const provider = describeProviderError(error);
            registry.track(key, registry.keys.get(key)?.kind ?? 'unknown', {
                retain: true,
                note: 'delete_failed',
            });
            results.push({
                key,
                deleted: false,
                provider,
            });
        }
    }

    return {
        attempted: keys.length,
        results,
        retained: registry.retainedKeys(),
    };
};