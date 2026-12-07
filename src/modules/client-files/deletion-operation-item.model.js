import mongoose from 'mongoose';
import { DELETION_ITEM_STATES, DELETION_ITEM_TRANSITIONS } from './client-file-operations.constants.js';
import { addStateMachine, objectIdRef, sanitizedFailureCategory } from './state-machine.js';

const deletionOperationItemSchema = new mongoose.Schema({
    kind: { type: String, enum: ['promotion', 'legacy'], required: true, default: 'promotion', immutable: true },
    deletionOperation: objectIdRef('DeletionOperation'),
    deletionOperationId: { type: String, required: true, immutable: true },
    trainer: objectIdRef('User'),
    client: objectIdRef('User'),
    file: objectIdRef('ClientFile'),
    promotionOperation: objectIdRef('PromotionOperation', { nullable: true }),
    promotionOperationId: { type: String, default: null, immutable: true },
    legacyUpload: objectIdRef('LegacyUpload', { nullable: true, immutable: true }),
    legacyUploadId: { type: String, default: null, immutable: true },
    destinationKey: { type: String, required: true, immutable: true },
    expectedUploadAttemptId: { type: String, default: null, immutable: true },
    state: { type: String, enum: DELETION_ITEM_STATES, required: true, default: 'pending' },
    tombstoneMetadata: { type: mongoose.Schema.Types.Mixed, default: null, immutable: true },
    verifiedMetadata: {
        objectType: { type: String, default: null },
        deletionOperationId: { type: String, default: null },
        promotionOperationId: { type: String, default: null },
        uploadAttemptId: { type: String, default: null },
        contentLength: { type: Number, default: null },
    },
    verifiedAt: { type: Date, default: null },
    failureCategory: sanitizedFailureCategory,
    attemptCount: { type: Number, default: 0, min: 0, validate: Number.isSafeInteger },
    lastAttemptAt: { type: Date, default: null },
}, { timestamps: true, versionKey: false });

deletionOperationItemSchema.pre('validate', function validateTombstoneIdentity() {
    if (this.kind === 'promotion') {
        if (!this.promotionOperationId || this.legacyUpload || this.legacyUploadId) {
            this.invalidate('promotionOperationId', 'Promotion deletion items require a promotion identity only');
        }
        const expectedKey = `client-files/${this.trainer}/${this.client}/${this.file}/${this.promotionOperationId}`;
        if (this.destinationKey !== expectedKey) this.invalidate('destinationKey', 'Destination key must match the recorded promotion scope');
        if (this.tombstoneMetadata?.objectType !== 'deletion-tombstone' ||
            this.tombstoneMetadata?.deletionOperationId !== this.deletionOperationId ||
            this.tombstoneMetadata?.promotionOperationId !== this.promotionOperationId ||
            (this.tombstoneMetadata?.uploadAttemptId ?? null) !== (this.expectedUploadAttemptId ?? null)) {
            this.invalidate('tombstoneMetadata', 'Tombstone metadata must match the durable operation identities');
        }
    } else if (this.kind === 'legacy') {
        if (this.promotionOperation || this.promotionOperationId || this.expectedUploadAttemptId || this.tombstoneMetadata) {
            this.invalidate('kind', 'Legacy deletion items cannot carry promotion or tombstone identities');
        }
        if (!this.legacyUpload || !this.legacyUploadId ||
            !this.destinationKey.startsWith(`client-files/${this.trainer}/${this.client}/`)) {
            this.invalidate('legacyUpload', 'Legacy deletion items require an exact owner-scoped ledger association');
        }
    }
});

deletionOperationItemSchema.index(
    { deletionOperation: 1, destinationKey: 1 },
    { unique: true, name: 'deletion_item_operation_destination_unique' }
);
deletionOperationItemSchema.index({ deletionOperation: 1, state: 1 }, { name: 'deletion_item_operation_state' });
deletionOperationItemSchema.index({ destinationKey: 1 }, { unique: true, name: 'deletion_item_destination_unique' });
addStateMachine(deletionOperationItemSchema, { transitions: DELETION_ITEM_TRANSITIONS, label: 'deletion item' });

const DeletionOperationItem = mongoose.models.DeletionOperationItem || mongoose.model('DeletionOperationItem', deletionOperationItemSchema);
export default DeletionOperationItem;
