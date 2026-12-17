import { createR2Client } from '../r2.client.js';
import { RunRegistry } from './registry.js';

/**
 * @typedef {object} HarnessContext
 * @property {import('@aws-sdk/client-s3').S3Client} client
 * @property {string} bucketName
 * @property {string} accountId
 * @property {RunRegistry} registry
 */

/**
 * @param {ReturnType<import('./guards.js').validateHarnessGuards>} settings
 * @returns {HarnessContext}
 */
export const createHarnessContext = (settings) => {
    const registry = new RunRegistry();
    const client = createR2Client({
        accountId: settings.accountId,
        accessKeyId: settings.accessKeyId,
        secretAccessKey: settings.secretAccessKey,
        bucketName: settings.bucketName,
        endpoint: settings.endpoint,
        region: settings.region,
    });
    return {
        client,
        bucketName: settings.bucketName,
        accountId: settings.accountId,
        registry,
    };
};