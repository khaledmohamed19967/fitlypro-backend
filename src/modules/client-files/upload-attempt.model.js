import mongoose from 'mongoose';
import { CLIENT_FILE_MIME_TYPES } from './client-files.constants.js';
import { UPLOAD_ATTEMPT_STATES, UPLOAD_ATTEMPT_TRANSITIONS } from './client-file-operations.constants.js';
import { addStateMachine, objectIdRef, sanitizedFailureCategory } from './state-machine.js';

const uploadAttemptSchema = new mongoose.Schema({
    uploadAttemptId: { type: String, required: true, immutable: true, match: /^[0-9a-f-]{36}$/i },
    trainer: objectIdRef('User'),
    client: objectIdRef('User'),
    file: objectIdRef('ClientFile'),
    folder: objectIdRef('ClientFolder', { nullable: true }),
    deletionOperation: objectIdRef('DeletionOperation', { nullable: true }),
    deletionOperationId: { type: String, default: null },
    stagingKey: { type: String, required: true, immutable: true },
    expectedMimeType: { type: String, enum: Object.keys(CLIENT_FILE_MIME_TYPES), required: true, immutable: true },
    expectedSize: { type: Number, required: true, min: 1, validate: Number.isSafeInteger, immutable: true },
    signedMetadata: {
        uploadAttemptId: { type: String, required: true, immutable: true },
    },
    sourceEtag: { type: String, default: null },
    state: { type: String, enum: UPLOAD_ATTEMPT_STATES, required: true, default: 'issued' },
    issuedAt: { type: Date, required: true, immutable: true },
    expiresAt: { type: Date, required: true, immutable: true },
    verifiedAt: { type: Date, default: null },
    claimToken: { type: String, default: null, select: false },
    claimUntil: { type: Date, default: null },
    failureCategory: sanitizedFailureCategory,
    recoveryCount: { type: Number, default: 0, min: 0, validate: Number.isSafeInteger },
    lastReconciledAt: { type: Date, default: null },
    version: { type: Number, default: 0, min: 0, validate: Number.isSafeInteger },
}, { timestamps: true, versionKey: false });

uploadAttemptSchema.pre('validate', function validateAttemptIdentity() {
    if (this.sourceEtag !== null && this.sourceEtag !== undefined && (typeof this.sourceEtag !== 'string' || !this.sourceEtag.length)) {
        this.invalidate('sourceEtag', 'Source ETag must be a non-empty opaque string');
    }
    if (this.$locals.persistedSourceEtag && this.sourceEtag !== this.$locals.persistedSourceEtag) {
        this.invalidate('sourceEtag', 'Verified source ETag is immutable once recorded');
    }
    if (this.signedMetadata?.uploadAttemptId !== this.uploadAttemptId) {
        this.invalidate('signedMetadata.uploadAttemptId', 'Signed metadata must match the immutable upload attempt ID');
    }
    if (this.trainer && this.client && this.uploadAttemptId) {
        const expected = `client-file-staging/${this.trainer}/${this.client}/${this.uploadAttemptId}`;
        if (this.stagingKey !== expected) this.invalidate('stagingKey', 'Staging key must match its owner and upload attempt');
    }
    if (this.expiresAt && this.issuedAt && this.expiresAt <= this.issuedAt) {
        this.invalidate('expiresAt', 'Upload expiry must be after issuance');
    }
});
uploadAttemptSchema.post('init', (document) => {
    document.$locals.persistedSourceEtag = document.sourceEtag;
});
uploadAttemptSchema.post('save', (document) => {
    document.$locals.persistedSourceEtag = document.sourceEtag;
});

uploadAttemptSchema.index({ uploadAttemptId: 1 }, { unique: true, name: 'uploadAttemptId_unique' });
uploadAttemptSchema.index({ stagingKey: 1 }, { unique: true, name: 'uploadAttempt_stagingKey_unique' });
uploadAttemptSchema.index({ trainer: 1, client: 1, file: 1, createdAt: -1 }, { name: 'uploadAttempt_owner_file_created' });
uploadAttemptSchema.index({ file: 1, state: 1 }, { name: 'uploadAttempt_file_state' });
addStateMachine(uploadAttemptSchema, { transitions: UPLOAD_ATTEMPT_TRANSITIONS, label: 'upload attempt' });

const UploadAttempt = mongoose.models.UploadAttempt || mongoose.model('UploadAttempt', uploadAttemptSchema);
export default UploadAttempt;
