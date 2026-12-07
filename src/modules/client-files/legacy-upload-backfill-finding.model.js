import mongoose from 'mongoose';
import {
    LEGACY_UPLOAD_FINDING_CODES,
    LEGACY_UPLOAD_FINDING_STATES,
} from './client-files-legacy.constants.js';
import { createLegacyFindingId } from './legacy-upload.identity.js';

const variantSchema = new mongoose.Schema({
    fingerprint: { type: String, required: true },
    values: { type: mongoose.Schema.Types.Mixed, required: true },
    firstSeenAt: { type: Date, required: true },
    lastSeenAt: { type: Date, required: true },
    firstRunId: { type: String, required: true },
    lastRunId: { type: String, required: true },
    occurrenceCount: { type: Number, required: true, min: 1, default: 1 },
}, { _id: false });

const findingSchema = new mongoose.Schema({
    findingId: { type: String, required: true, immutable: true },
    bucketIdentity: { type: String, required: true, immutable: true },
    schemaVersion: { type: Number, required: true, immutable: true },
    sourceFileId: { type: mongoose.Schema.Types.ObjectId, required: true, immutable: true },
    legacyUploadId: { type: String, default: null },
    findingCode: { type: String, enum: LEGACY_UPLOAD_FINDING_CODES, required: true, immutable: true },
    state: { type: String, enum: LEGACY_UPLOAD_FINDING_STATES, required: true, default: 'unresolved' },
    firstRunId: { type: String, required: true, immutable: true },
    lastRunId: { type: String, required: true },
    firstSeenAt: { type: Date, required: true },
    lastSeenAt: { type: Date, required: true },
    variants: { type: [variantSchema], default: [] },
    rawStorageKey: { type: mongoose.Schema.Types.Mixed, default: null },
}, { timestamps: true, versionKey: false });

findingSchema.index({ findingId: 1 }, { unique: true, name: 'legacy_findingId_unique' });
findingSchema.index({ sourceFileId: 1, state: 1 }, { name: 'legacy_finding_source_state' });
findingSchema.pre('validate', function validateStableFindingIdentity() {
    if (this.bucketIdentity && this.sourceFileId && this.findingCode && this.schemaVersion === 1) {
        const expected = createLegacyFindingId({
            bucketIdentity: this.bucketIdentity,
            sourceFileId: this.sourceFileId,
            findingCode: this.findingCode,
        });
        if (this.findingId !== expected) this.invalidate('findingId', 'Finding ID does not match its stable source identity');
    }
});

const LegacyUploadBackfillFinding = mongoose.models.LegacyUploadBackfillFinding || mongoose.model('LegacyUploadBackfillFinding', findingSchema);
export default LegacyUploadBackfillFinding;
