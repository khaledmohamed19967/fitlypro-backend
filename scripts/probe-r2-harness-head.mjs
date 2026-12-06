/**
 * Read-only HEAD for a single harness-namespaced object (investigation / ops).
 *
 * Requires RUN_REAL_R2_TESTS=true and R2_TEST_* from Testing `.env`.
 * Does not delete or write objects.
 *
 * Usage:
 *   RUN_REAL_R2_TESTS=true node scripts/probe-r2-harness-head.mjs --key=<full-object-key>
 */
import {
    createHarnessContext,
    describeProviderError,
    headObjectHarness,
    loadTestingDotenv,
    NAMESPACE_ROOT,
    validateHarnessGuards,
} from '../src/integrations/cloudflare-r2/r2-real-harness/index.js';

const keyArg = process.argv.find((arg) => arg.startsWith('--key='))?.slice('--key='.length);

loadTestingDotenv();

if (!keyArg) {
    console.error('Missing --key=<full-object-key>');
    process.exit(1);
}

if (!keyArg.startsWith(`${NAMESPACE_ROOT}/`)) {
    console.error('Refusing: key must be under integration-tests/architecture-amendment/');
    process.exit(1);
}

const settings = validateHarnessGuards(process.env, { requireOptIn: true });
const ctx = createHarnessContext(settings);

try {
    const head = await headObjectHarness({
        client: ctx.client,
        bucketName: ctx.bucketName,
        key: keyArg,
    });
    console.info(
        JSON.stringify({
            scope: 'r2-real-harness',
            event: 'probe_head_ok',
            bucket: ctx.bucketName,
            key: keyArg,
            contentLength: head.contentLength,
            contentType: head.contentType,
            etag: head.etag,
            metadataKeys: Object.keys(head.metadata ?? {}),
        })
    );
} catch (error) {
    const described = describeProviderError(error);
    console.info(
        JSON.stringify({
            scope: 'r2-real-harness',
            event: 'probe_head_failed',
            bucket: ctx.bucketName,
            key: keyArg,
            ...described,
        })
    );
    process.exitCode = described.httpStatusCode === 404 ? 0 : 1;
} finally {
    ctx.client.destroy?.();
}