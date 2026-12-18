/**
 * Run subscription notification enqueue and outbox delivery.
 * Usage: node scripts/run-notification-jobs.mjs
 */
import mongoose from 'mongoose';
import config from '../src/config/index.js';
import { runNotificationJobs } from '../src/modules/notifications/notification.scheduler.js';

const main = async () => {
    if (!config.database.url) {
        throw new Error('APP_DB_URL is required');
    }
    await mongoose.connect(config.database.url);
    const result = await runNotificationJobs();
    console.log(
        JSON.stringify({
            ok: result.ok,
            locked: result.locked,
            scanned: result.scanned,
            enqueued: result.enqueued,
            recovery: result.recovery,
            subscription: result.subscription,
            delivery: result.delivery,
            remainingWork: result.remainingWork,
            failures: result.failures,
            stoppedForBudget: result.stoppedForBudget,
        })
    );
    if (!result.ok) process.exitCode = 1;
};

main()
    .catch((error) => {
        console.error(error?.message || 'Notification job failed');
        process.exitCode = 1;
    })
    .finally(async () => {
        if (mongoose.connection.readyState) await mongoose.disconnect();
    });
