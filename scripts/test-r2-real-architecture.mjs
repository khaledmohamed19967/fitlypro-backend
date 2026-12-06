/**
 * Real Cloudflare R2 architecture verification (opt-in only).
 *
 * Loads Testing `.env` explicitly, validates guards, then runs provider tests
 * against bucket `fitlyflow-r2-architecture-test` only.
 *
 * Requires RUN_REAL_R2_TESTS=true. Does not use application R2_* variables.
 */
import {
    createHarnessContext,
    loadTestingDotenv,
    REQUIRED_TEST_BUCKET,
    runAllArchitectureTests,
    safeCleanupRunObjects,
    validateHarnessGuards,
} from '../src/integrations/cloudflare-r2/r2-real-harness/index.js';

loadTestingDotenv();

let ctx = null;
let settings = null;

const log = (event, payload = {}) => {
    console.info(JSON.stringify({ scope: 'r2-real-harness', event, ...payload }));
};

const main = async () => {
    settings = validateHarnessGuards(process.env, { requireOptIn: true });
    ctx = createHarnessContext(settings);

    log('run_started', {
        bucket: REQUIRED_TEST_BUCKET,
        runId: ctx.registry.runId,
        namespace: ctx.registry.namespace,
    });

    const results = await runAllArchitectureTests(ctx);
    for (const result of results) {
        log('test_result', {
            name: result.name,
            pass: result.pass,
            status: result.status ?? (result.pass ? 'passed' : 'failed'),
            ...(result.deploymentGate ? { deploymentGate: true } : {}),
        });
    }

    const providerVerified = results.filter(
        (result) =>
            result.name !== 'genuine_delayed_provider_race' &&
            result.status !== 'NOT_VERIFIED' &&
            result.pass
    ).length;
    const sequentialOnly = results.length - 1;

    log('run_summary', {
        runId: ctx.registry.runId,
        providerChecksPassed: providerVerified,
        sequentialChecksTotal: sequentialOnly,
        deploymentGateStatus: 'NOT_VERIFIED',
    });

    const failed = results.filter(
        (result) => result.status !== 'NOT_VERIFIED' && !result.pass
    );
    if (failed.length) process.exitCode = 1;
};

main()
    .catch((error) => {
        log('run_failed', {
            message: error?.message ?? String(error),
            code: error?.code ?? null,
        });
        process.exitCode = 1;
    })
    .finally(async () => {
        if (!ctx) return;
        try {
            const cleanup = await safeCleanupRunObjects(ctx);
            log('cleanup_completed', {
                runId: ctx.registry.runId,
                attempted: cleanup.attempted,
                retainedCount: cleanup.retained.length,
            });
            for (const row of cleanup.results ?? []) {
                if (row.deleted === false && row.provider) {
                    log('cleanup_delete_failed', {
                        key: row.key,
                        provider: row.provider,
                    });
                }
            }
            if (cleanup.retained.length) {
                for (const item of cleanup.retained) {
                    log('object_retained', {
                        key: item.key,
                        kind: item.kind,
                        note: item.note ?? null,
                    });
                }
            }
        } catch (error) {
            log('cleanup_failed', { message: error?.message ?? String(error) });
        } finally {
            ctx.client.destroy?.();
        }
    });