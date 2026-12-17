import {
    NAMESPACE_ROOT,
    OPT_IN_ENV_VAR,
    OPT_IN_ENV_VALUE,
    PRODUCTION_R2_ENV_KEYS,
    REQUIRED_TEST_BUCKET,
    REQUIRED_TEST_REGION,
    TEST_ENV_KEYS,
} from './constants.js';

export class HarnessGuardError extends Error {
    constructor(message, code = 'GUARD_REJECTED') {
        super(message);
        this.name = 'HarnessGuardError';
        this.code = code;
    }
}

const trim = (value) => (typeof value === 'string' ? value.trim() : '');

const expectedEndpointHost = (accountId) =>
    `${accountId.toLowerCase()}.r2.cloudflarestorage.com`;

/**
 * Build R2 client settings from R2_TEST_* only. Never reads R2_* application variables.
 *
 * @param {NodeJS.ProcessEnv} env
 */
export const readTestR2ConfigFromEnv = (env) => {
    const config = Object.fromEntries(
        TEST_ENV_KEYS.map((key) => [key, trim(env[key])])
    );
    const missing = TEST_ENV_KEYS.filter((key) => !config[key]);
    if (missing.length) {
        throw new HarnessGuardError(
            `Missing required test R2 variables: ${missing.join(', ')}`,
            'MISSING_CREDENTIALS'
        );
    }
    return {
        accountId: config.R2_TEST_ACCOUNT_ID,
        accessKeyId: config.R2_TEST_ACCESS_KEY_ID,
        secretAccessKey: config.R2_TEST_SECRET_ACCESS_KEY,
        bucketName: config.R2_TEST_BUCKET_NAME,
        endpoint: config.R2_TEST_ENDPOINT,
        region: config.R2_TEST_REGION,
    };
};

/**
 * @param {NodeJS.ProcessEnv} env
 * @param {{ requireOptIn?: boolean }} [options]
 */
export const validateHarnessGuards = (env, options = {}) => {
    const requireOptIn = options.requireOptIn !== false;

    if (requireOptIn && trim(env[OPT_IN_ENV_VAR]) !== OPT_IN_ENV_VALUE) {
        throw new HarnessGuardError(
            `${OPT_IN_ENV_VAR} must be exactly "${OPT_IN_ENV_VALUE}" before any real R2 request`,
            'OPT_IN_REQUIRED'
        );
    }

    const testConfig = readTestR2ConfigFromEnv(env);

    if (testConfig.bucketName !== REQUIRED_TEST_BUCKET) {
        throw new HarnessGuardError(
            `R2_TEST_BUCKET_NAME must be exactly "${REQUIRED_TEST_BUCKET}"`,
            'BUCKET_MISMATCH'
        );
    }

    if (testConfig.region !== REQUIRED_TEST_REGION) {
        throw new HarnessGuardError(
            `R2_TEST_REGION must be exactly "${REQUIRED_TEST_REGION}"`,
            'REGION_MISMATCH'
        );
    }

    if (!/^[a-f0-9]{32}$/i.test(testConfig.accountId)) {
        throw new HarnessGuardError('R2_TEST_ACCOUNT_ID must be a 32-character hex Cloudflare account ID', 'INVALID_ACCOUNT');
    }

    let parsedEndpoint;
    try {
        parsedEndpoint = new URL(testConfig.endpoint);
    } catch {
        throw new HarnessGuardError('R2_TEST_ENDPOINT is not a valid URL', 'INVALID_ENDPOINT');
    }

    const expectedHost = expectedEndpointHost(testConfig.accountId);
    if (
        parsedEndpoint.protocol !== 'https:' ||
        parsedEndpoint.hostname.toLowerCase() !== expectedHost ||
        parsedEndpoint.username ||
        parsedEndpoint.password ||
        parsedEndpoint.search ||
        parsedEndpoint.hash ||
        (parsedEndpoint.pathname !== '' && parsedEndpoint.pathname !== '/')
    ) {
        throw new HarnessGuardError(
            `R2_TEST_ENDPOINT must be https://${expectedHost} with no path or query`,
            'ENDPOINT_ACCOUNT_MISMATCH'
        );
    }

    if (trim(env.NODE_ENV) === 'production' || trim(env.APP_NODE_ENV) === 'production') {
        throw new HarnessGuardError(
            'Refusing real R2 harness while NODE_ENV or APP_NODE_ENV is production',
            'PRODUCTION_MODE'
        );
    }

    return {
        ...testConfig,
        endpoint: parsedEndpoint.toString().replace(/\/$/, ''),
        namespaceRoot: NAMESPACE_ROOT,
    };
};

/** Assert harness code paths never assemble config from production R2 env names. */
export const assertNoProductionR2Fallback = (envKeysUsed) => {
    const forbidden = envKeysUsed.filter((key) => PRODUCTION_R2_ENV_KEYS.includes(key));
    if (forbidden.length) {
        throw new Error(`Harness must not read production R2 env keys: ${forbidden.join(', ')}`);
    }
};