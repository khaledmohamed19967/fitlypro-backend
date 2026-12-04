/**
 * Sequential + concurrent PDF export lifecycle test against the real Elevate
 * renderers, using the same Chromium process model as Vercel
 * (@sparticuz/chromium launches with --single-process --no-zygote).
 *
 * Run: node scripts/test-pdf-export-lifecycle.mjs [--count 20] [--multi-process]
 *
 * No database, no API server. Local Chromium must be installed:
 *   npx playwright install chromium
 */
import { readFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';

const argv = process.argv.slice(2);
const countArg = argv.indexOf('--count');
const COUNT = countArg >= 0 ? Math.max(2, Number(argv[countArg + 1]) || 20) : 20;
if (!argv.includes('--multi-process')) {
    process.env.PDF_LOCAL_SINGLE_PROCESS = '1';
}
// Short deadline so a hung export fails fast instead of stalling the suite.
const DEADLINE_MS = 20_000;

const renderer = await import('../src/modules/plan-exports/pdf/htmlPdfRenderer.js');
const { renderElevateWorkoutPdf, renderElevateNutritionPdf } = await import(
    '../src/modules/plan-exports/templates/elevate/index.js'
);

const __dirname = dirname(fileURLToPath(import.meta.url));
const FIXTURES = join(__dirname, '../src/modules/plan-exports/studio/fixtures');
const workoutFixture = JSON.parse(readFileSync(join(FIXTURES, 'workout-basic.json'), 'utf8'));
const nutritionFixture = JSON.parse(readFileSync(join(FIXTURES, 'nutrition-basic.json'), 'utf8'));

const results = [];
const pass = (name) => {
    results.push({ name, ok: true });
    console.log(`PASS: ${name}`);
};
const fail = (name, detail) => {
    results.push({ name, ok: false, detail });
    console.log(`FAIL: ${name} — ${detail}`);
};

const isPdf = (buf) =>
    Buffer.isBuffer(buf) && buf.length > 100 && buf.subarray(0, 5).toString() === '%PDF-';

const browserState = () =>
    typeof renderer.getPdfBrowserState === 'function' ? renderer.getPdfBrowserState() : null;

/** Minimal trace that records renderer events in memory (no console noise). */
const createCapturingTrace = (exportId) => {
    const events = [];
    return {
        events,
        log: (event, payload = {}) => events.push({ event, ...payload }),
        time: async (stage, fn) => {
            const t0 = Date.now();
            try {
                const value = await fn();
                events.push({ event: 'stage', stage, ok: true, ms: Date.now() - t0 });
                return value;
            } catch (error) {
                events.push({ event: 'stage', stage, ok: false, ms: Date.now() - t0 });
                throw error;
            }
        },
        exportId,
    };
};

const runExport = async (index) => {
    const planType = index % 2 === 1 ? 'workout' : 'nutrition';
    const exportId = `lifecycle-${String(index).padStart(2, '0')}`;
    const trace = createCapturingTrace(exportId);
    const started = Date.now();
    const row = { index, exportId, planType, pid: process.pid };
    try {
        const pdf =
            planType === 'workout'
                ? await renderElevateWorkoutPdf(workoutFixture, { trace, deadlineMs: DEADLINE_MS })
                : await renderElevateNutritionPdf(nutritionFixture, { trace, deadlineMs: DEADLINE_MS });
        row.result = isPdf(pdf) ? 'ok' : 'invalid_pdf';
        row.bytes = pdf?.length ?? 0;
    } catch (error) {
        row.result = 'failed';
        row.phase = error?.pdfPhase ?? 'unknown';
        row.status = error?.statusCode ?? null;
        row.message = String(error?.message || error).split('\n')[0].slice(0, 120);
    }
    row.ms = Date.now() - started;
    const browserEvent = trace.events.find((e) => e.event === 'browser');
    row.browserInstanceId = browserEvent?.browserInstanceId ?? null;
    row.reused = browserEvent?.reused ?? null;
    row.disconnects = trace.events.filter((e) => e.event === 'browser_disconnected').length;
    row.cleanup = trace.events.some((e) => e.event === 'cleanup_completed')
        ? 'completed'
        : 'n/a';
    row.activeAfter = renderer.getActivePdfRenderCount();
    return row;
};

const rows = [];
for (let i = 1; i <= COUNT; i += 1) {
    rows.push(await runExport(i));
}

console.table(
    rows.map((r) => ({
        '#': r.index,
        type: r.planType,
        result: r.result,
        ms: r.ms,
        instance: r.browserInstanceId,
        reused: r.reused,
        disconnects: r.disconnects,
        phase: r.phase ?? '',
        cleanup: r.cleanup,
        active: r.activeAfter,
        message: r.message ?? '',
    }))
);

const failures = rows.filter((r) => r.result !== 'ok');
if (failures.length === 0) {
    pass(`${COUNT} sequential alternating workout/nutrition exports succeed`);
} else {
    fail(
        `${COUNT} sequential alternating workout/nutrition exports succeed`,
        `${failures.length} failed: #${failures.map((f) => f.index).join(', #')}`
    );
}

const instances = new Set(rows.map((r) => r.browserInstanceId).filter(Boolean));
if (failures.length === 0 && instances.size === 1) {
    pass('one browser instance served every sequential export (reuse preserved)');
} else {
    fail(
        'one browser instance served every sequential export (reuse preserved)',
        `instances=${instances.size}`
    );
}

if (rows.every((r) => r.activeAfter === 0)) {
    pass('active render count returns to 0 after every export');
} else {
    fail('active render count returns to 0 after every export', 'leak');
}

// Concurrent exports on the shared browser (Vercel Fluid compute can overlap requests).
const concurrent = await Promise.allSettled([
    renderElevateWorkoutPdf(workoutFixture, { deadlineMs: DEADLINE_MS }),
    renderElevateNutritionPdf(nutritionFixture, { deadlineMs: DEADLINE_MS }),
    renderElevateWorkoutPdf(workoutFixture, { deadlineMs: DEADLINE_MS }),
]);
if (concurrent.every((r) => r.status === 'fulfilled' && isPdf(r.value))) {
    pass('3 concurrent exports on the shared browser succeed');
} else {
    fail(
        '3 concurrent exports on the shared browser succeed',
        concurrent
            .map((r) => (r.status === 'fulfilled' ? 'ok' : String(r.reason?.message).split('\n')[0]))
            .join(' | ')
    );
}

/** Crash Chromium the way an OOM / platform kill would (no graceful close). */
const crashBrowser = async (browser) => {
    const gone = new Promise((resolve) => {
        browser.once('disconnected', resolve);
        setTimeout(resolve, 5_000).unref?.();
    });
    const cdp = await browser.newBrowserCDPSession();
    // The reply never arrives once the process is gone — don't await it.
    cdp.send('Browser.crash').catch(() => {});
    await gone;
};

// Browser crashes between exports: next export must relaunch, not hang/fail.
let capturedBrowser = null;
await renderer.renderHtmlToPdf('<!DOCTYPE html><html><body><h1>capture</h1></body></html>', {
    deadlineMs: DEADLINE_MS,
    preparePage: (page) => {
        capturedBrowser = page.context().browser();
    },
});
const stateBeforeCrash = browserState();
if (capturedBrowser && stateBeforeCrash) {
    await crashBrowser(capturedBrowser);
    await new Promise((resolve) => setTimeout(resolve, 300));
    const afterKill = await runExport(COUNT + 1);
    if (
        afterKill.result === 'ok' &&
        afterKill.browserInstanceId !== stateBeforeCrash.browserInstanceId
    ) {
        pass('export after idle browser crash relaunches and succeeds');
    } else {
        fail('export after idle browser crash relaunches and succeeds', JSON.stringify(afterKill));
    }
} else {
    fail('export after idle browser crash relaunches and succeeds', 'no browser state exposed');
}

// Browser crashes mid-render: fail fast with browser_disconnected, not the deadline.
if (typeof renderer.getPdfBrowserState === 'function') {
    const started = Date.now();
    try {
        await renderer.renderHtmlToPdf('<!DOCTYPE html><html><body><h1>kill</h1></body></html>', {
            deadlineMs: DEADLINE_MS,
            preparePage: async (page) => {
                await crashBrowser(page.context().browser());
                await new Promise((resolve) => setTimeout(resolve, 15_000));
            },
        });
        fail('mid-render browser death fails fast', 'no throw');
    } catch (error) {
        const ms = Date.now() - started;
        if (error?.pdfPhase === 'browser_disconnected' && ms < 5_000) {
            pass(`mid-render browser death fails fast (${ms}ms, phase browser_disconnected)`);
        } else {
            fail('mid-render browser death fails fast', `${ms}ms phase=${error?.pdfPhase}`);
        }
    }
    const recovered = await runExport(COUNT + 2);
    if (recovered.result === 'ok') {
        pass('export after mid-render death succeeds');
    } else {
        fail('export after mid-render death succeeds', JSON.stringify(recovered));
    }
}

// Deadline: fails 504 render_deadline, retires the browser, leaks no page.
{
    let deadlineBrowser = null;
    const before = browserState();
    try {
        await renderer.renderHtmlToPdf('<!DOCTYPE html><html><body><h1>slow</h1></body></html>', {
            deadlineMs: 1_500,
            preparePage: async (page) => {
                deadlineBrowser = page.context().browser();
                await new Promise((resolve) => setTimeout(resolve, 4_000));
            },
        });
        fail('deadline returns 504 render_deadline', 'no throw');
    } catch (error) {
        if (error?.statusCode === 504 && error?.pdfPhase === 'render_deadline') {
            pass('deadline returns 504 render_deadline');
        } else {
            fail('deadline returns 504 render_deadline', `${error?.statusCode} ${error?.pdfPhase}`);
        }
    }
    // Let the abandoned preparePage finish; it must not resurrect anything.
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    const openPages = deadlineBrowser?.isConnected()
        ? deadlineBrowser.contexts().reduce((n, c) => n + c.pages().length, 0)
        : 0;
    if (renderer.getActivePdfRenderCount() === 0 && openPages === 0) {
        pass('no active renders or open pages after deadline');
    } else {
        fail(
            'no active renders or open pages after deadline',
            `active=${renderer.getActivePdfRenderCount()} pages=${openPages}`
        );
    }
    const next = await runExport(COUNT + 3);
    if (
        next.result === 'ok' &&
        before &&
        next.browserInstanceId !== before.browserInstanceId &&
        !deadlineBrowser?.isConnected()
    ) {
        pass('timed-out browser is retired + closed; next export uses a fresh browser');
    } else {
        fail(
            'timed-out browser is retired + closed; next export uses a fresh browser',
            JSON.stringify({ next, before, oldConnected: deadlineBrowser?.isConnected() })
        );
    }
}

await renderer.closeHtmlPdfBrowser().catch(() => {});

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
