import mongoose from 'mongoose';
import { DELETION_OPERATION_STATES, DELETION_OPERATION_TRANSITIONS } from './client-file-operations.constants.js';
import { addStateMachine, objectIdRef, sanitizedFailureCategory } from './state-machine.js';

const deletionOperationSchema = new mongoose.Schema({
    deletionOperationId: { type: String, required: true, immutable: true, match: /^[0-9a-f-]{36}$/i },
    trainer: objectIdRef('User'),
    client: objectIdRef('User'),
    scopeType: { type: String, enum: ['folder', 'file'], required: true, immutable: true },
    rootFolder: objectIdRef('ClientFolder', { nullable: true, immutable: true }),
    rootFile: objectIdRef('ClientFile', { nullable: true, immutable: true }),
    state: { type: String, enum: DELETION_OPERATION_STATES, required: true, default: 'claimed' },
    active: { type: Boolean, required: true, default: true },
    leaseToken: { type: String, default: null, select: false },
    leaseUntil: { type: Date, default: null },
    version: { type: Number, default: 0, min: 0, validate: Number.isSafeInteger },
    itemCount: { type: Number, default: 0, min: 0, validate: Number.isSafeInteger },
    verifiedItemCount: { type: Number, default: 0, min: 0, validate: Number.isSafeInteger },
    folderCount: { type: Number, default: 0, min: 0, validate: Number.isSafeInteger },
    fileCount: { type: Number, default: 0, min: 0, validate: Number.isSafeInteger },
    objectsDeleted: { type: Number, default: 0, min: 0, validate: Number.isSafeInteger },
    failureCategory: sanitizedFailureCategory,
    startedAt: { type: Date, default: null },
    completedAt: { type: Date, default: null },
}, { timestamps: true, versionKey: false });

deletionOperationSchema.pre('validate', function validateDeletionScope() {
    if (this.scopeType === 'folder' && !this.rootFolder) this.invalidate('rootFolder', 'Folder deletion requires a root folder ID');
    if (this.scopeType === 'file' && !this.rootFile) this.invalidate('rootFile', 'File deletion requires a root file ID');
    if (this.scopeType === 'folder' && this.rootFile) this.invalidate('rootFile', 'Folder deletion cannot include a root file ID');
    if (this.scopeType === 'file' && this.rootFolder) this.invalidate('rootFolder', 'File deletion cannot include a root folder ID');
    if (this.verifiedItemCount > this.itemCount) this.invalidate('verifiedItemCount', 'Verified item count cannot exceed item count');
});

deletionOperationSchema.index({ deletionOperationId: 1 }, { unique: true, name: 'deletionOperationId_unique' });
deletionOperationSchema.index({ trainer: 1, client: 1, state: 1, createdAt: -1 }, { name: 'deletion_owner_state_created' });
deletionOperationSchema.index(
    { trainer: 1, client: 1, scopeType: 1, rootFolder: 1, rootFile: 1 },
    { unique: true, partialFilterExpression: { active: true }, name: 'deletion_one_active_scope' }
);
deletionOperationSchema.index({ state: 1, leaseUntil: 1 }, { name: 'deletion_state_leaseUntil' });
addStateMachine(deletionOperationSchema, { transitions: DELETION_OPERATION_TRANSITIONS, label: 'deletion operation' });

const DeletionOperation = mongoose.models.DeletionOperation || mongoose.model('DeletionOperation', deletionOperationSchema);
export default DeletionOperation;
