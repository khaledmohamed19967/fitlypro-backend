/**
 * Local-only Firebase configuration diagnostic.
 * Prints presence, parse, field, and initialization status.
 * Never prints credential values and never sends an FCM message.
 *
 * node scripts/inspect-firebase-config.mjs
 */
import { inspectFirebaseConfiguration } from '../src/integrations/firebase/admin.js';

const report = inspectFirebaseConfiguration();
console.log(JSON.stringify(report, null, 2));
process.exit(report.initializationSucceeded && report.messagingAvailable ? 0 : 1);
