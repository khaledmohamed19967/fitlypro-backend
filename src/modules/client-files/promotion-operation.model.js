import mongoose from 'mongoose';
import { PROMOTION_OPERATION_STATES, PROMOTION_OPERATION_TRANSITIONS } from './client-file-operations.constants.js';
import { addStateMachine, objectIdRef, sanitizedFailureCategory } from './state-machine.js';

const promotionOperationSchema = new mongoose.Schema({
    promotionOperationId: { type: String, required: true, immutable: true, match: /^[0-9a-f-]{36}$/i },
    uploadAttempt: objectIdRef('UploadAttempt'),
    uploadAttemptId: { type: String, required: true, immutable: true },
    file: objectIdRef('ClientFile'),
    trainer: objectIdRef('User'),
    client: objectIdRef('User'),
    folder: objectIdRef('ClientFolder', { nullable: true }),
    sourceKey: { type: String, required: true, immutable: true },
    sourceEtag: { type: String, required: true, immutable: true, minlength: 1 },
    destinationKey: { type: String, required: true, immutable: true },
    expectedMetadata: {
        objectType: { type: String, enum: ['promoted-file'], required: true, immutable: true },
        uploadAttemptId: { type: String, required: true, immutable: true },
        promotionOperationId: { type: String, required: true, immutable: true },
        fileId: { type: String, required: true, immutable: true },
    },
    expectedContentType: { type: String, required: true, immutable: true },
    expectedContentLength: { type: Number, required: true, min: 1, validate: Number.isSafeInteger, immutable: true },
    state: { type: String, enum: PROMOTION_OPERATION_STATES, required: true, default: 'allocated' },
    active: { type: Boolean, default: true, required: true },
    leaseToken: { type: String, default: null, select: false },
    leaseUntil: { type: Date, default: null },
    version: { type: Number, default: 0, min: 0, validate: Number.isSafeInteger },
    attemptCount: { type: Number, default: 0, min: 0, validate: Number.isSafeInteger },
    verifiedMetadata: {
        objectType: { type: String, default: null },
        uploadAttemptId: { type: String, default: null },
        promotionOperationId: { type: String, default: null },
        fileId: { type: String, default: null },
        contentType: { type: String, default: null },
        contentLength: { type: Number, default: null },
        etag: { type: String, default: null },
    },
    verifiedAt: { type: Date, default: null },
    failureCategory: sanitizedFailureCategory,
    lastReconciledAt: { type: Date, default: null },
}, { timestamps: true, versionKey: false });

promotionOperationSchema.pre('validate', function validatePromotionKeys() {
    if (this.expectedMetadata?.objectType !== 'promoted-file') {
        this.invalidate('expectedMetadata.objectType', 'Expected object type must be promoted-file');
    }
    if (this.trainer && this.client && this.uploadAttemptId) {
        const expectedSource = `client-file-staging/${this.trainer}/${this.client}/${this.uploadAttemptId}`;
        if (this.sourceKey !== expectedSource) this.invalidate('sourceKey', 'Source key must match the recorded upload attempt scope');
    }
    if (this.promotionOperationId && this.trainer && this.client && this.file) {
        const expected = `client-files/${this.trainer}/${this.client}/${this.file}/${this.promotionOperationId}`;
        if (this.destinationKey !== expected) this.invalidate('destinationKey', 'Destination key must match this promotion operation scope');
    }
    if (this.expectedMetadata?.uploadAttemptId !== this.uploadAttemptId) {
        this.invalidate('expectedMetadata.uploadAttemptId', 'Expected metadata must match the upload attempt');
    }
    if (this.expectedMetadata?.promotionOperationId !== this.promotionOperationId) {
        this.invalidate('expectedMetadata.promotionOperationId', 'Expected metadata must match the promotion operation');
    }
    if (this.expectedMetadata?.fileId !== String(this.file)) {
        this.invalidate('expectedMetadata.fileId', 'Expected metadata must match the file');
    }
});

promotionOperationSchema.index({ promotionOperationId: 1 }, { unique: true, name: 'promotionOperationId_unique' });
promotionOperationSchema.index({ destinationKey: 1 }, { unique: true, name: 'promotion_destinationKey_unique' });
promotionOperationSchema.index({ file: 1, state: 1, createdAt: -1 }, { name: 'promotion_file_state_created' });
promotionOperationSchema.index(
    { uploadAttemptId: 1 },
    { unique: true, partialFilterExpression: { active: true }, name: 'promotion_one_active_per_attempt' }
);
promotionOperationSchema.index({ state: 1, leaseUntil: 1 }, { name: 'promotion_state_leaseUntil' });
addStateMachine(promotionOperationSchema, { transitions: PROMOTION_OPERATION_TRANSITIONS, label: 'promotion operation' });

const PromotionOperation = mongoose.models.PromotionOperation || mongoose.model('PromotionOperation', promotionOperationSchema);
export default PromotionOperation;
