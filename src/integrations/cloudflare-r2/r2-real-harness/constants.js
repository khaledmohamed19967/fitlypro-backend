/** Dedicated architecture-verification bucket — hard-coded; not overridable. */
export const REQUIRED_TEST_BUCKET = 'fitlyflow-r2-architecture-test';

export const REQUIRED_TEST_REGION = 'auto';

export const OPT_IN_ENV_VAR = 'RUN_REAL_R2_TESTS';

export const OPT_IN_ENV_VALUE = 'true';

export const NAMESPACE_ROOT = 'integration-tests/architecture-amendment';

export const TEST_ENV_KEYS = Object.freeze([
    'R2_TEST_ACCOUNT_ID',
    'R2_TEST_ACCESS_KEY_ID',
    'R2_TEST_SECRET_ACCESS_KEY',
    'R2_TEST_BUCKET_NAME',
    'R2_TEST_ENDPOINT',
    'R2_TEST_REGION',
]);

/** Forbidden fallbacks — harness must never read these for client creation. */
export const PRODUCTION_R2_ENV_KEYS = Object.freeze([
    'R2_ACCOUNT_ID',
    'R2_ACCESS_KEY_ID',
    'R2_SECRET_ACCESS_KEY',
    'R2_BUCKET_NAME',
    'R2_ENDPOINT',
    'R2_REGION',
]);