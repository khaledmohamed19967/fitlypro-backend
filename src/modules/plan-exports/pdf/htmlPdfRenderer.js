/**
 * Chromium HTML → PDF renderer (Playwright).
 * Reuses a single browser + a single long-lived BrowserContext; creates an
 * isolated page per render.
 *
 * Local: full `playwright` + locally installed Chromium.
 * Vercel/serverless: `playwright-core` + `@sparticuz/chromium`.
 *
 * @sparticuz/chromium runs with `--single-process`: the renderer lives inside
 * the browser process, and closing a BrowserContext tears that process down.
 * The context must therefore live exactly as long as its browser — renders
 * only open/close pages. Closing a context per export made every reuse fail
 * (alternating success/failure in Production).
 *
 * Supports local template asset routing (avoids duplicated data-URI HTML bloat)
 * and remote image cache/coalescing with stage budgets + export deadline.
 */

import { existsSync, readFileSync } from 'fs';
import { extname, join, normalize, sep } from 'path';
import { ApiError } from '../../../utils/ApiError.js';
import { EXERCISE_IMAGE_FALLBACK } from './exerciseImageFallback.js';
import { htmlHasRemoteImages } from './pdfExportTrace.js';

/**
 * @typedef {object} BrowserSession
 * @property {number} instanceId
 * @property {import('playwright-core').Browser} browser
 * @property {import('playwright-core').BrowserContext} context
 * @property {number} launchedAt
 * @property {number} activeRenders
 * @property {number} rendersServed
 * @property {boolean} retired  No new renders; closed once activeRenders hits 0.
 * @property {boolean} closing
 * @property {number | null} disconnectedAt
 */

/** @type {BrowserSession | null} */
let currentSession = null;
/** @type {Promise<BrowserSession> | null} */
let launching = null;
let nextBrowserInstanceId = 1;
/** Active renders across all sessions in this process. */
let activeRenders = 0;

/** Upper bound for page/browser teardown so cleanup never hangs a request. */
const CLEANUP_TIMEOUT_MS = 5_000;

/** Origin used with Playwright routing for relative Elevate template assets. */
export const ELEVATE_PDF_ASSET_ORIGIN = 'http://elevate-pdf.local';

const LOCAL_ASSET_MIME_BY_EXT = Object.freeze({
    '.css': 'text/css; charset=utf-8',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.gif': 'image/gif',
    '.svg': 'image/svg+xml',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2',
    '.ttf': 'font/ttf',
    '.otf': 'font/otf',
    '.html': 'text/html; charset=utf-8',
});

const DEFAULT_PDF_OPTIONS = Object.freeze({
    format: 'A4',
    printBackground: true,
    preferCSSPageSize: true,
    margin: {
        top: '14mm',
        right: '12mm',
        bottom: '16mm',
        left: '12mm',
    },
});

/** Bound for setContent — does not wait on remote network idleness. */
const SET_CONTENT_TIMEOUT_MS = 30_000;

/**
 * Per remote http(s) image: wait for load/error, then fall back.
 * Runs in parallel across images (no sequential waterfall).
 */
const REMOTE_IMAGE_TIMEOUT_MS = 3_000;

/** Hard wall-clock budget for the entire image settle stage. */
const REMOTE_IMAGE_STAGE_BUDGET_MS = 8_000;

/** Best-effort wait for webfonts (bundled or CDN fonts). */
const FONT_READY_TIMEOUT_MS = 2_000;

/** Default total render deadline (leave headroom under Vercel maxDuration 60s). */
const DEFAULT_RENDER_DEADLINE_MS = 50_000;

/**
 * Vercel sets `VERCEL=1`. Lambda sets `AWS_LAMBDA_FUNCTION_NAME`.
 * `PDF_USE_SERVERLESS_CHROMIUM=1` forces the serverless launch path (tests).
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {boolean}
 */
export const isServerlessPdfRuntime = (env = process.env) =>
    env.VERCEL === '1' ||
    Boolean(env.AWS_LAMBDA_FUNCTION_NAME) ||
    env.PDF_USE_SERVERLESS_CHROMIUM === '1';

/**
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {number}
 */
export const resolvePdfRenderDeadlineMs = (env = process.env) => {
    const raw = Number(env.PDF_EXPORT_DEADLINE_MS);
    if (Number.isFinite(raw) && raw >= 5_000 && raw <= 300_000) {
        return Math.floor(raw);
    }
    return DEFAULT_RENDER_DEADLINE_MS;
};

/**
 * Resolve which Playwright package + launch options to use.
 * Does not launch a browser.
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {Promise<{
 *   mode: 'serverless' | 'local',
 *   launchOptions: import('playwright-core').LaunchOptions,
 * }>}
 */
export const resolvePdfBrowserLaunchPlan = async (env = process.env) => {
    if (isServerlessPdfRuntime(env)) {
        const serverlessChromium = (await import('@sparticuz/chromium')).default;
        // PDF export does not need WebGL; reduces extract/work on cold start.
        if (typeof serverlessChromium.setGraphicsMode === 'function') {
            serverlessChromium.setGraphicsMode(false);
        }

        return {
            mode: 'serverless',
            launchOptions: {
                args: [...serverlessChromium.args, '--font-render-hinting=medium'],
                executablePath: await serverlessChromium.executablePath(),
                headless: true,
            },
        };
    }

    // PDF_LOCAL_SINGLE_PROCESS=1 mirrors the @sparticuz/chromium process model
    // (renderer inside the browser process) so lifecycle tests match Vercel.
    const singleProcessArgs =
        env.PDF_LOCAL_SINGLE_PROCESS === '1'
            ? ['--single-process', '--no-zygote', '--no-sandbox']
            : [];

    return {
        mode: 'local',
        launchOptions: {
            headless: true,
            args: ['--font-render-hinting=medium', ...singleProcessArgs],
        },
    };
};

/**
 * @returns {Promise<typeof import('playwright-core').chromium>}
 */
const loadPlaywrightChromium = async () => {
    if (isServerlessPdfRuntime()) {
        const mod = await import('playwright-core');
        return mod.chromium;
    }
    const mod = await import('playwright');
    return mod.chromium;
};

/**
 * Structured lifecycle log that is never allowed to throw.
 *
 * @param {{ log?: (event: string, payload?: object) => void } | null} trace
 * @param {string} event
 * @param {object} [payload]
 */
const emit = (trace, event, payload = {}) => {
    try {
        if (trace && typeof trace.log === 'function') {
            trace.log(event, payload);
        } else {
            console.info(
                JSON.stringify({ scope: 'plan-export', event, ...payload })
            );
        }
    } catch {
        // Logging must never break PDF generation.
    }
};

/**
 * @template T
 * @param {Promise<T>} promise
 * @param {number} ms
 * @returns {Promise<T | undefined>}
 */
const settleWithin = (promise, ms) => {
    let timer = null;
    return Promise.race([
        Promise.resolve(promise).catch(() => undefined),
        new Promise((resolve) => {
            timer = setTimeout(resolve, ms);
        }),
    ]).finally(() => clearTimeout(timer));
};

/**
 * @param {BrowserSession} session
 */
const isSessionUsable = (session) =>
    Boolean(session) &&
    !session.retired &&
    session.disconnectedAt === null &&
    session.browser.isConnected();

/**
 * Close a retired/dead session's browser once no render is using it.
 * Idempotent: safe to call from any render's cleanup.
 *
 * @param {BrowserSession} session
 */
const closeSessionIfIdle = async (session) => {
    if (!session || session.activeRenders > 0 || session.closing) return;
    if (!session.retired && session.disconnectedAt === null) return;
    session.closing = true;
    if (currentSession === session) currentSession = null;
    await settleWithin(session.browser.close(), CLEANUP_TIMEOUT_MS);
};

/**
 * Stop handing out a session (deadline hit, page crash, …). The browser is
 * closed once its in-flight renders finish.
 *
 * @param {BrowserSession} session
 * @param {string} reason
 */
const retireSession = (session, reason) => {
    if (!session || session.retired) return;
    session.retired = true;
    if (currentSession === session) currentSession = null;
    emit(null, 'browser_retired', {
        browserInstanceId: session.instanceId,
        reason,
        activeRenders: session.activeRenders,
        rendersServed: session.rendersServed,
    });
};

/**
 * @param {object | null} trace
 * @returns {Promise<BrowserSession>}
 */
const launchSession = async (trace) => {
    const instanceId = nextBrowserInstanceId++;
    const started = Date.now();
    emit(trace, 'browser_launch_started', { browserInstanceId: instanceId });

    let browser = null;
    try {
        const chromiumApi = await loadPlaywrightChromium();
        const plan = await resolvePdfBrowserLaunchPlan();
        browser = await chromiumApi.launch(plan.launchOptions);

        /** @type {BrowserSession} */
        const session = {
            instanceId,
            browser,
            context: null,
            launchedAt: Date.now(),
            activeRenders: 0,
            rendersServed: 0,
            retired: false,
            closing: false,
            disconnectedAt: null,
        };

        browser.on('disconnected', () => {
            session.disconnectedAt = Date.now();
            // Identity check: a stale browser must never clear a newer session.
            if (currentSession === session) currentSession = null;
            emit(null, 'browser_disconnected', {
                browserInstanceId: instanceId,
                aliveMs: session.disconnectedAt - session.launchedAt,
                activeRenders: session.activeRenders,
                rendersServed: session.rendersServed,
                expected: session.closing,
            });
        });

        session.context = await browser.newContext({
            baseURL: `${ELEVATE_PDF_ASSET_ORIGIN}/`,
        });

        emit(trace, 'browser_launch_completed', {
            browserInstanceId: instanceId,
            launchMs: Date.now() - started,
        });
        emit(trace, 'context_created', { browserInstanceId: instanceId });
        return session;
    } catch (error) {
        if (browser) {
            await settleWithin(browser.close(), CLEANUP_TIMEOUT_MS);
        }
        const message = error instanceof Error ? error.message : String(error);
        const launchError = new ApiError(
            500,
            message.includes("Executable doesn't exist")
                ? 'PDF generation failed: Playwright Chromium binary missing. Ensure "npx playwright install" has been run (local) or the serverless Chromium package is available (Vercel).'
                : `PDF generation failed: browser launch error: ${message}`
        );
        launchError.pdfPhase = 'browser_launch';
        throw launchError;
    }
};

/**
 * @param {object | null} trace
 * @returns {Promise<{ session: BrowserSession, reused: boolean }>}
 */
const acquireSession = async (trace) => {
    if (currentSession && isSessionUsable(currentSession)) {
        return { session: currentSession, reused: true };
    }
    if (currentSession) {
        // isConnected() can lag behind a dead single-process browser.
        const stale = currentSession;
        retireSession(stale, 'unusable_on_acquire');
        void closeSessionIfIdle(stale);
    }

    if (launching) {
        const session = await launching;
        return { session, reused: true };
    }

    launching = launchSession(trace)
        .then((session) => {
            currentSession = session;
            return session;
        })
        .finally(() => {
            launching = null;
        });

    const session = await launching;
    return { session, reused: false };
};

/**
 * @param {string} assetRoot
 * @param {string} pathname
 * @returns {{ body: Buffer, contentType: string } | null}
 */
const readLocalAsset = (assetRoot, pathname) => {
    const cleaned = decodeURIComponent(String(pathname || ''))
        .replace(/^\/+/, '')
        .replace(/\\/g, '/');
    if (
        !cleaned ||
        cleaned.includes('..') ||
        cleaned.startsWith('/') ||
        /^[a-zA-Z]:/.test(cleaned)
    ) {
        return null;
    }

    const absolute = normalize(join(assetRoot, cleaned));
    const root = normalize(assetRoot + sep);
    if (absolute !== normalize(assetRoot) && !absolute.startsWith(root)) {
        return null;
    }
    if (!existsSync(absolute)) return null;

    const ext = extname(absolute).toLowerCase();
    const contentType =
        LOCAL_ASSET_MIME_BY_EXT[ext] || 'application/octet-stream';
    return { body: readFileSync(absolute), contentType };
};

/**
 * `page.setContent` does not reliably honor context baseURL for every relative
 * URL — rewrite Elevate asset refs to the routed origin.
 *
 * @param {string} html
 * @returns {string}
 */
export const absolutizeElevateAssetUrls = (html) =>
    String(html || '').replace(
        /\b(href|src)=["'](?!https?:|data:|mailto:|#)([^"']+)["']/gi,
        (match, attr, rawUrl) => {
            const url = String(rawUrl || '')
                .trim()
                .replace(/^\.\//, '')
                .replace(/^\/+/, '');
            if (!url) return match;
            if (
                !/^(images|fonts|styles\.css)/i.test(url) &&
                !/\.(css|png|jpe?g|webp|gif|svg|woff2?|ttf|otf)$/i.test(url)
            ) {
                return match;
            }
            return `${attr}="${ELEVATE_PDF_ASSET_ORIGIN}/${url}"`;
        }
    );

/**
 * Serve local template assets + cache identical remote image responses
 * within a single page render (in-flight coalescing).
 *
 * @param {import('playwright-core').Page} page
 * @param {{ localAssetRoot?: string }} [options]
 * @returns {Promise<() => Promise<void>>}
 */
const installResourceRouting = async (page, options = {}) => {
    const localAssetRoot = options.localAssetRoot;
    /** @type {Map<string, { status: number, headers: Record<string, string>, body: Buffer }>} */
    const cache = new Map();
    /** @type {Map<string, Promise<{ status: number, headers: Record<string, string>, body: Buffer }>>} */
    const inflight = new Map();

    await page.route('**/*', async (route) => {
        const request = route.request();
        const resourceType = request.resourceType();
        const url = request.url();

        if (localAssetRoot && url.startsWith(ELEVATE_PDF_ASSET_ORIGIN)) {
            const asset = readLocalAsset(
                localAssetRoot,
                new URL(url).pathname
            );
            if (!asset) {
                await route.abort().catch(() => {});
                return;
            }
            await route
                .fulfill({
                    status: 200,
                    body: asset.body,
                    contentType: asset.contentType,
                    headers: { 'Cache-Control': 'public, max-age=3600' },
                })
                .catch(() => {});
            return;
        }

        if (resourceType !== 'image' || !/^https?:\/\//i.test(url)) {
            await route.continue();
            return;
        }

        const cached = cache.get(url);
        if (cached) {
            await route.fulfill(cached);
            return;
        }

        try {
            let pending = inflight.get(url);
            if (!pending) {
                pending = (async () => {
                    const response = await route.fetch({
                        timeout: REMOTE_IMAGE_TIMEOUT_MS,
                    });
                    const body = await response.body();
                    return {
                        status: response.status(),
                        headers: response.headers(),
                        body,
                    };
                })().finally(() => {
                    inflight.delete(url);
                });
                inflight.set(url, pending);
            }

            const entry = await pending;
            if (entry.status >= 200 && entry.status < 400) {
                cache.set(url, entry);
            }
            await route.fulfill(entry);
        } catch {
            // Let settleRemoteImages swap the <img> to the local SVG fallback.
            await route.abort('failed').catch(() => {});
        }
    });

    return async () => {
        await page.unroute('**/*').catch(() => {});
        cache.clear();
        inflight.clear();
    };
};

/**
 * Wait for remote images in parallel with a per-image timeout + stage budget.
 * Failed / timed-out images swap to the Elevate exercise SVG placeholder.
 * Data-URI and relative images are left untouched.
 *
 * @param {import('playwright-core').Page} page
 * @param {{ timeoutMs?: number, stageBudgetMs?: number, fallbackSrc?: string }} [options]
 * @returns {Promise<{ settled: number, failed: number, timedOutStage: boolean }>}
 */
export const settleRemoteImages = async (page, options = {}) => {
    const timeoutMs = options.timeoutMs ?? REMOTE_IMAGE_TIMEOUT_MS;
    const stageBudgetMs = options.stageBudgetMs ?? REMOTE_IMAGE_STAGE_BUDGET_MS;
    const fallbackSrc = options.fallbackSrc ?? EXERCISE_IMAGE_FALLBACK;

    const settlePromise = page.evaluate(
        async ({ timeoutMs: limit, fallbackSrc: fallback }) => {
            const images = [...document.images].filter((img) => {
                const src = img.currentSrc || img.getAttribute('src') || '';
                return /^https?:\/\//i.test(src);
            });

            if (!images.length) return { settled: 0, failed: 0 };

            const results = await Promise.all(
                images.map(
                    (img) =>
                        new Promise((resolve) => {
                            let done = false;
                            const finish = (ok) => {
                                if (done) return;
                                done = true;
                                if (!ok) {
                                    img.removeAttribute('srcset');
                                    img.src = fallback;
                                }
                                resolve(ok ? 'ok' : 'fail');
                            };

                            if (img.complete) {
                                finish(img.naturalWidth > 0);
                                return;
                            }

                            const timer = setTimeout(() => finish(false), limit);
                            img.addEventListener(
                                'load',
                                () => {
                                    clearTimeout(timer);
                                    finish(true);
                                },
                                { once: true }
                            );
                            img.addEventListener(
                                'error',
                                () => {
                                    clearTimeout(timer);
                                    finish(false);
                                },
                                { once: true }
                            );
                        })
                )
            );

            return {
                settled: results.length,
                failed: results.filter((r) => r === 'fail').length,
            };
        },
        { timeoutMs, fallbackSrc }
    );

    const budgetPromise = new Promise((resolve) => {
        setTimeout(
            () => resolve({ settled: -1, failed: -1, timedOutStage: true }),
            stageBudgetMs
        );
    });

    const result = await Promise.race([settlePromise, budgetPromise]);

    if (result.timedOutStage) {
        // Force remaining remote images to fallback so pdf() is not blocked on decode.
        await page
            .evaluate((fallback) => {
                for (const img of document.images) {
                    const src = img.currentSrc || img.getAttribute('src') || '';
                    if (!/^https?:\/\//i.test(src)) continue;
                    if (!img.complete || img.naturalWidth === 0) {
                        img.removeAttribute('srcset');
                        img.src = fallback;
                    }
                }
            }, fallbackSrc)
            .catch(() => {});
        return { settled: 0, failed: 0, timedOutStage: true };
    }

    return { ...result, timedOutStage: false };
};

/**
 * Best-effort font readiness so CDN webfonts can apply without blocking forever.
 *
 * @param {import('playwright-core').Page} page
 * @param {number} [timeoutMs]
 */
const waitForFontsReady = async (page, timeoutMs = FONT_READY_TIMEOUT_MS) => {
    try {
        await Promise.race([
            page.evaluate(() => document.fonts.ready),
            page.evaluate(
                (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
                timeoutMs
            ),
        ]);
    } catch {
        // Fonts are optional for export success.
    }
};

/**
 * @template T
 * @param {Promise<T>} promise
 * @param {number} ms
 * @param {string} phase
 * @returns {Promise<T>}
 */
const withDeadline = async (promise, ms, phase) => {
    let timer = null;
    try {
        return await Promise.race([
            promise,
            new Promise((_, reject) => {
                timer = setTimeout(() => {
                    const error = new ApiError(
                        504,
                        'PDF generation timed out'
                    );
                    error.pdfPhase = phase;
                    reject(error);
                }, ms);
            }),
        ]);
    } finally {
        if (timer) clearTimeout(timer);
    }
};

/**
 * Render a full HTML document to a PDF Buffer.
 *
 * @param {string} html
 * @param {import('playwright-core').Page.pdfOptions & {
 *   preparePage?: (page: import('playwright-core').Page) => Promise<void> | void,
 *   trace?: {
 *     time?: (stage: string, fn: () => Promise<any>, detail?: object) => Promise<any>,
 *     log?: (event: string, payload?: object) => void,
 *   },
 *   deadlineMs?: number,
 *   localAssetRoot?: string,
 * }} [pdfOptions]
 * @returns {Promise<Buffer>}
 */
export const renderHtmlToPdf = async (html, pdfOptions = {}) => {
    if (!html || typeof html !== 'string') {
        throw new ApiError(500, 'PDF generation failed');
    }

    const {
        preparePage,
        trace = null,
        deadlineMs = resolvePdfRenderDeadlineMs(),
        localAssetRoot,
        ...chromePdfOptions
    } = pdfOptions;

    // After the export settles (deadline / disconnect), the abandoned render
    // body may keep running until its page closes; keep it out of the trace.
    let settled = false;
    const log = (event, payload = {}) => {
        if (!settled && trace) emit(trace, event, payload);
    };
    const logCleanup = (event, payload = {}) => {
        if (trace) emit(trace, event, payload);
    };
    const time =
        trace && typeof trace.time === 'function'
            ? (stage, fn, detail) =>
                  settled ? fn() : trace.time(stage, fn, detail)
            : async (_stage, fn) => fn();

    /** @type {import('playwright-core').Page | null} */
    let page = null;
    /** @type {BrowserSession | null} */
    let session = null;
    let uninstallRoute = null;
    let deadlineTimer = null;
    let deadlineFired = false;
    let detachDisconnectListener = () => {};
    const renderStarted = Date.now();
    activeRenders += 1;

    const deadline = new Promise((_, reject) => {
        deadlineTimer = setTimeout(() => {
            deadlineFired = true;
            log('timeout_fired', { phase: 'render_deadline', deadlineMs });
            const error = new ApiError(504, 'PDF generation timed out');
            error.pdfPhase = 'render_deadline';
            reject(error);
        }, deadlineMs);
    });
    deadline.catch(() => {});
    log('timeout_started', { phase: 'render_deadline', deadlineMs });

    const render = async () => {
        const acquired = await time(
            'browser_launch_or_reuse',
            () => acquireSession(trace),
            {}
        );
        const activeSession = acquired.session;
        if (settled) {
            // Deadline fired while launching; cleanup already ran.
            throw new ApiError(504, 'PDF generation timed out');
        }
        session = activeSession;
        activeSession.activeRenders += 1;
        activeSession.rendersServed += 1;

        if (acquired.reused) {
            log('browser_reuse', {
                browserInstanceId: activeSession.instanceId,
                browserAgeMs: Date.now() - activeSession.launchedAt,
                rendersServed: activeSession.rendersServed,
            });
        }
        log('browser', {
            browserInstanceId: activeSession.instanceId,
            reused: acquired.reused,
            activeRenders,
            sessionActiveRenders: activeSession.activeRenders,
            mode: isServerlessPdfRuntime() ? 'serverless' : 'local',
            localAssetRouting: Boolean(localAssetRoot),
        });

        const body = async () => {
            const createdPage = await time('page_create', () =>
                activeSession.context.newPage()
            );
            if (settled) {
                await settleWithin(createdPage.close(), CLEANUP_TIMEOUT_MS);
                throw new ApiError(504, 'PDF generation timed out');
            }
            page = createdPage;
            page.on('crash', () => {
                log('page_crashed', {
                    browserInstanceId: activeSession.instanceId,
                });
                retireSession(activeSession, 'page_crash');
            });
            log('page_created', {
                browserInstanceId: activeSession.instanceId,
            });

            const htmlForPage = localAssetRoot
                ? absolutizeElevateAssetUrls(html)
                : html;

            // Remote image pipeline is optional. Local asset routing is
            // required when production HTML keeps relative Elevate paths.
            const needsRemoteImagePipeline = htmlHasRemoteImages(htmlForPage);
            if (localAssetRoot || needsRemoteImagePipeline) {
                uninstallRoute = await installResourceRouting(page, {
                    localAssetRoot,
                });
            } else {
                log('image_pipeline_skipped', { reason: 'no_remote_images' });
            }

            log('set_content_started');
            await time('set_content', () =>
                page.setContent(htmlForPage, {
                    // load: ensure routed CSS/fonts/images apply before measure.
                    waitUntil: localAssetRoot ? 'load' : 'domcontentloaded',
                    timeout: SET_CONTENT_TIMEOUT_MS,
                })
            );
            log('set_content_completed');

            const remainingAfterContent = Math.max(
                1_000,
                deadlineMs - (Date.now() - renderStarted)
            );
            const imageBudget = Math.min(
                REMOTE_IMAGE_STAGE_BUDGET_MS,
                Math.floor(remainingAfterContent * 0.35)
            );

            log('image_settling_started', {
                remoteImages: needsRemoteImagePipeline,
            });
            const imageStats = needsRemoteImagePipeline
                ? await time(
                      'image_settle',
                      () =>
                          settleRemoteImages(page, {
                              stageBudgetMs: imageBudget,
                          }),
                      { stageBudgetMs: imageBudget }
                  )
                : await time(
                      'image_settle',
                      async () => ({
                          settled: 0,
                          failed: 0,
                          timedOutStage: false,
                          skipped: true,
                      }),
                      { skipped: true, reason: 'no_remote_images' }
                  );
            log('image_settling_completed', {
                imagesSettled: imageStats?.settled ?? null,
                imagesFailed: imageStats?.failed ?? null,
                stageTimedOut: Boolean(imageStats?.timedOutStage),
            });

            await time('font_ready', () => waitForFontsReady(page));
            log('font_readiness_completed');

            if (typeof preparePage === 'function') {
                await time('prepare_page', () => preparePage(page));
            }
            log('page_preparation_completed');

            const remainingForPdf = Math.max(
                2_000,
                deadlineMs - (Date.now() - renderStarted)
            );

            log('page_pdf_started', { remainingMs: remainingForPdf });
            const pdf = await time('page_pdf', () =>
                withDeadline(
                    page.pdf({
                        ...DEFAULT_PDF_OPTIONS,
                        ...chromePdfOptions,
                    }),
                    remainingForPdf,
                    'page_pdf'
                )
            );

            const buffer = Buffer.isBuffer(pdf) ? pdf : Buffer.from(pdf);
            log('page_pdf_completed', { pdfBytes: buffer.length });
            log('pdf_buffer', {
                pdfBytes: buffer.length,
                imageSettleTimedOut: Boolean(imageStats?.timedOutStage),
                imagesSettled: imageStats?.settled ?? null,
                imagesFailed: imageStats?.failed ?? null,
            });

            return buffer;
        };

        // Fail as soon as the browser dies instead of waiting for the deadline.
        // Per-render listener (removed in cleanup) so settled renders are not
        // retained by a long-lived browser.
        const browserDied = new Promise((_, reject) => {
            const onDisconnected = () => {
                const error = new ApiError(
                    500,
                    'PDF generation failed: browser disconnected'
                );
                error.pdfPhase = 'browser_disconnected';
                reject(error);
            };
            if (activeSession.disconnectedAt !== null) {
                onDisconnected();
                return;
            }
            activeSession.browser.once('disconnected', onDisconnected);
            detachDisconnectListener = () =>
                activeSession.browser.off('disconnected', onDisconnected);
        });
        return Promise.race([body(), browserDied]);
    };

    try {
        return await Promise.race([render(), deadline]);
    } catch (error) {
        if (error?.pdfPhase === 'browser_disconnected') {
            log('browser_disconnected', {
                browserInstanceId: session?.instanceId ?? null,
                msSinceRenderStart: Date.now() - renderStarted,
            });
        }
        // A wedged browser must not serve the next export.
        if (
            session &&
            (error?.pdfPhase === 'render_deadline' ||
                error?.pdfPhase === 'page_pdf' ||
                error?.name === 'TimeoutError')
        ) {
            retireSession(session, error.pdfPhase || 'timeout');
        }
        if (error instanceof ApiError) {
            if (!error.pdfPhase) {
                error.pdfPhase = 'pdf_render';
            }
            throw error;
        }
        if (
            error instanceof Error &&
            error.message.includes("Executable doesn't exist")
        ) {
            const launchError = new ApiError(
                500,
                'PDF generation failed: Playwright Chromium binary missing. Ensure "npx playwright install" has been run (local) or the serverless Chromium package is available (Vercel).'
            );
            launchError.pdfPhase = 'browser_launch';
            throw launchError;
        }
        const message =
            error instanceof Error ? error.message : 'Unknown PDF renderer error';
        const renderError = new ApiError(
            500,
            `PDF generation failed: ${message}`
        );
        renderError.pdfPhase = 'pdf_render';
        throw renderError;
    } finally {
        settled = true;
        clearTimeout(deadlineTimer);
        detachDisconnectListener();
        if (!deadlineFired) {
            logCleanup('timeout_cancelled', { phase: 'render_deadline' });
        }
        const cleanupStarted = Date.now();
        logCleanup('cleanup_started', {
            browserInstanceId: session?.instanceId ?? null,
        });

        // Only the page is closed: closing the context would kill a
        // --single-process browser (see module header).
        const closingPage = page;
        page = null;
        if (typeof uninstallRoute === 'function') {
            await settleWithin(uninstallRoute(), CLEANUP_TIMEOUT_MS);
        }
        if (closingPage) {
            await settleWithin(closingPage.close(), CLEANUP_TIMEOUT_MS);
            logCleanup('page_closed', {
                browserInstanceId: session?.instanceId ?? null,
            });
        }

        activeRenders = Math.max(0, activeRenders - 1);
        if (session) {
            session.activeRenders = Math.max(0, session.activeRenders - 1);
            await closeSessionIfIdle(session);
        }

        logCleanup('cleanup_completed', {
            browserInstanceId: session?.instanceId ?? null,
            cleanupMs: Date.now() - cleanupStarted,
            browserRetired: Boolean(session?.retired),
            browserDisconnected: session ? session.disconnectedAt !== null : null,
        });
    }
};

/**
 * Close the shared browser (tests / graceful shutdown).
 * Refuses to close while other renders are active.
 */
export const closeHtmlPdfBrowser = async () => {
    if (activeRenders > 0) {
        return false;
    }
    if (launching) {
        await launching.catch(() => {});
    }
    const session = currentSession;
    currentSession = null;
    if (session) {
        session.retired = true;
        await closeSessionIfIdle(session);
    }
    return true;
};

/**
 * Safe snapshot of the shared browser for diagnostics/tests (no plan data).
 *
 * @returns {{ browserInstanceId: number, connected: boolean, retired: boolean, activeRenders: number, rendersServed: number, ageMs: number } | null}
 */
export const getPdfBrowserState = () => {
    const session = currentSession;
    if (!session) return null;
    return {
        browserInstanceId: session.instanceId,
        connected: isSessionUsable(session),
        retired: session.retired,
        activeRenders: session.activeRenders,
        rendersServed: session.rendersServed,
        ageMs: Date.now() - session.launchedAt,
    };
};

export const getActivePdfRenderCount = () => activeRenders;

/** Alias used by older Nutrition PDF regression tests. */
export const getHtmlPdfActivePageCount = getActivePdfRenderCount;

export default {
    renderHtmlToPdf,
    settleRemoteImages,
    closeHtmlPdfBrowser,
    isServerlessPdfRuntime,
    resolvePdfBrowserLaunchPlan,
    resolvePdfRenderDeadlineMs,
    getActivePdfRenderCount,
    getHtmlPdfActivePageCount,
    getPdfBrowserState,
    absolutizeElevateAssetUrls,
    ELEVATE_PDF_ASSET_ORIGIN,
};
