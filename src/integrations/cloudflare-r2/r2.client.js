import { S3Client } from '@aws-sdk/client-s3';
import config from '../../config/index.js';
import { ApiError } from '../../utils/ApiError.js';

const DEFAULT_ENDPOINT = (accountId) =>
    `https://${accountId}.r2.cloudflarestorage.com`;

let client;

const resolveR2Settings = (r2Config) => {
    const accountId = r2Config?.accountId?.trim();
    const accessKeyId = r2Config?.accessKeyId?.trim();
    const secretAccessKey = r2Config?.secretAccessKey?.trim();
    const bucketName = r2Config?.bucketName?.trim();
    const expectedEndpoint = accountId ? DEFAULT_ENDPOINT(accountId) : null;
    const endpoint = r2Config?.endpoint?.trim() || expectedEndpoint;
    const region = r2Config?.region?.trim() || 'auto';

    if (!accountId || !accessKeyId || !secretAccessKey || !bucketName || !endpoint) {
        throw new ApiError(503, 'R2 storage is not configured');
    }

    let parsedEndpoint;
    try {
        parsedEndpoint = new URL(endpoint);
    } catch {
        throw new ApiError(503, 'R2 storage configuration is invalid');
    }

    if (
        !/^[a-f0-9]{32}$/i.test(accountId) ||
        parsedEndpoint.protocol !== 'https:' ||
        parsedEndpoint.hostname.toLowerCase() !== new URL(expectedEndpoint).hostname ||
        parsedEndpoint.username ||
        parsedEndpoint.password ||
        parsedEndpoint.search ||
        parsedEndpoint.hash ||
        (parsedEndpoint.pathname !== '' && parsedEndpoint.pathname !== '/') ||
        !region
    ) {
        throw new ApiError(503, 'R2 storage configuration is invalid');
    }

    return {
        accessKeyId,
        secretAccessKey,
        bucketName,
        endpoint: parsedEndpoint.toString().replace(/\/$/, ''),
        region,
    };
};

export const isR2Configured = (r2Config = config.r2) => {
    try {
        resolveR2Settings(r2Config);
        return true;
    } catch {
        return false;
    }
};

/** Create an R2-compatible S3 client. Exposed for isolated configuration tests. */
export const createR2Client = (r2Config = config.r2) => {
    const settings = resolveR2Settings(r2Config);
    return new S3Client({
        endpoint: settings.endpoint,
        region: settings.region,
        credentials: {
            accessKeyId: settings.accessKeyId,
            secretAccessKey: settings.secretAccessKey,
        },
    });
};

/** Return the single lazily initialized client used by storage operations. */
export const getR2Client = () => {
    if (!client) {
        client = createR2Client();
    }
    return client;
};

export const getR2BucketName = () => resolveR2Settings(config.r2).bucketName;

