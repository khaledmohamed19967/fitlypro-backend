/**
 * Safety guard tests for the real R2 architecture harness (no network).
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    HarnessGuardError,
    OPT_IN_ENV_VAR,
    OPT_IN_ENV_VALUE,
    PRODUCTION_R2_ENV_KEYS,
    REQUIRED_TEST_BUCKET,
    TEST_ENV_KEYS,
    assertNoProductionR2Fallback,
    readTestR2ConfigFromEnv,
    testingDotenvPath,
    validateHarnessGuards,
} from '../src/integrations/cloudflare-r2/r2-real-harness/index.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const results = [];
const pass = (name) => {
    results.push({ name, ok: true });
    console.log(`PASS: ${name}`);
};
const fail = (name, detail) => {
    results.push({ name, ok: false, detail });
    console.log(`FAIL: ${name} — ${detail}`);
};

const baseEnv = () => ({
    [OPT_IN_ENV_VAR]: OPT_IN_ENV_VALUE,
    R2_TEST_ACCOUNT_ID: '1234567890abcdef1234567890abcdef',
    R2_TEST_ACCESS_KEY_ID: 'test-access-key-id',
    R2_TEST_SECRET_ACCESS_KEY: 'test-secret-access-key',
    R2_TEST_BUCKET_NAME: REQUIRED_TEST_BUCKET,
    R2_TEST_ENDPOINT: 'https://1234567890abcdef1234567890abcdef.r2.cloudflarestorage.com',
    R2_TEST_REGION: 'auto',
});

const expectGuard = (fn, code) => {
    assert.throws(fn, (error) => {
        assert.ok(error instanceof HarnessGuardError);
        assert.equal(error.code, code);
        return true;
    });
};

try {
    expectGuard(
        () => validateHarnessGuards({ ...baseEnv(), [OPT_IN_ENV_VAR]: 'false' }),
        'OPT_IN_REQUIRED'
    );
    pass('Rejects when RUN_REAL_R2_TESTS is not exactly true');

    expectGuard(
        () => validateHarnessGuards({ ...baseEnv(), RUN_REAL_R2_TESTS: undefined }),
        'OPT_IN_REQUIRED'
    );
    pass('Rejects when opt-in variable is missing');

    expectGuard(
        () =>
            validateHarnessGuards({
                ...baseEnv(),
                R2_TEST_BUCKET_NAME: 'fitlyflow-production-files',
            }),
        'BUCKET_MISMATCH'
    );
    pass('Rejects incorrect bucket name');

    expectGuard(
        () => readTestR2ConfigFromEnv({ R2_TEST_BUCKET_NAME: REQUIRED_TEST_BUCKET }),
        'MISSING_CREDENTIALS'
    );
    pass('Rejects missing R2_TEST credentials before network');

    expectGuard(
        () =>
            validateHarnessGuards({
                ...baseEnv(),
                R2_TEST_ENDPOINT: 'https://ffffffffffffffffffffffffffffffff.r2.cloudflarestorage.com',
            }),
        'ENDPOINT_ACCOUNT_MISMATCH'
    );
    pass('Rejects endpoint/account mismatch');

    const settings = validateHarnessGuards(baseEnv());
    assert.equal(settings.bucketName, REQUIRED_TEST_BUCKET);
    pass('Accepts valid guarded test configuration');

    assertNoProductionR2Fallback(TEST_ENV_KEYS);
    assert.ok(
        !TEST_ENV_KEYS.some((key) => PRODUCTION_R2_ENV_KEYS.includes(key)),
        'TEST_ENV_KEYS must not alias production names'
    );
    pass('Harness reads only R2_TEST_* env names (no production fallbacks)');

    const gitignore = readFileSync(join(root, '.gitignore'), 'utf8');
    assert.match(gitignore, /^\.env$/m);
    pass('Repository .gitignore includes .env');

    const envPath = testingDotenvPath();
    assert.ok(envPath.endsWith(`${join('', '.env')}`) || envPath.includes('.env'));
    pass('Harness resolves Testing .env path at repository root');
} catch (error) {
    fail('guard suite', error?.message ?? String(error));
}

const failed = results.filter((result) => !result.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);