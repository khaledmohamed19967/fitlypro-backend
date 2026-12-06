import mongoose from 'mongoose';
import { LEGACY_UPLOAD_BACKFILL_STATES } from './client-files-legacy.constants.js';

const runSchema = new mongoose.Schema({
    jobKey: { type: String, required: true },
    runId: { type: String, required: true, immutable: true },
    kind: { type: String, enum: ['initial', 'catch_up'], required: true },
    state: { type: String, enum: LEGACY_UPLOAD_BACKFILL_STATES, required: true, default: 'pending' },
    highWaterId: { type: mongoose.Schema.Types.ObjectId, default: null },
    lastProcessedId: { type: mongoose.Schema.Types.ObjectId, default: null },
    checkpointVersion: { type: Number, required: true, default: 0, min: 0 },
    leaseToken: { type: String, default: null, select: false },
    leaseExpiresAt: { type: Date, default: null },
    counts: {
        scanned: { type: Number, default: 0, min: 0 },
        inserted: { type: Number, default: 0, min: 0 },
        matchedExisting: { type: Number, default: 0, min: 0 },
        unresolved: { type: Number, default: 0, min: 0 },
        conflicts: { type: Number, default: 0, min: 0 },
    },
    lastFailureCategory: { type: String, default: null },
    startedAt: { type: Date, default: null },
    completedAt: { type: Date, default: null },
}, { timestamps: true, versionKey: false });

runSchema.index({ runId: 1 }, { unique: true, name: 'legacy_backfill_runId_unique' });
runSchema.index(
    { jobKey: 1 },
    { unique: true, partialFilterExpression: { state: 'running' }, name: 'legacy_backfill_one_active_job' }
);
runSchema.index({ jobKey: 1, createdAt: -1 }, { name: 'legacy_backfill_job_history' });

const LegacyUploadBackfillRun = mongoose.models.LegacyUploadBackfillRun || mongoose.model('LegacyUploadBackfillRun', runSchema);
export default LegacyUploadBackfillRun;
