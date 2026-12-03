import mongoose from 'mongoose';

/** Immutable before/after record for a successful subscription update. */
const clientSubscriptionAuditSchema = new mongoose.Schema(
    {
        subscriptionId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'ClientSubscription',
            required: true,
            immutable: true,
        },
        trainerId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'User',
            required: true,
            immutable: true,
        },
        clientId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'User',
            required: true,
            immutable: true,
        },
        previousPackageDuration: {
            type: String,
            required: true,
            immutable: true,
        },
        newPackageDuration: {
            type: String,
            required: true,
            immutable: true,
        },
        previousEndDate: {
            type: Date,
            default: null,
            immutable: true,
        },
        newEndDate: {
            type: Date,
            default: null,
            immutable: true,
        },
        actorId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'User',
            required: true,
            immutable: true,
        },
        modifiedAt: {
            type: Date,
            required: true,
            immutable: true,
        },
    },
    { timestamps: true }
);

clientSubscriptionAuditSchema.index({ subscriptionId: 1, modifiedAt: -1, _id: -1 });
clientSubscriptionAuditSchema.index({ trainerId: 1, clientId: 1, modifiedAt: -1 });

const ClientSubscriptionAudit = mongoose.model(
    'ClientSubscriptionAudit',
    clientSubscriptionAuditSchema
);

export default ClientSubscriptionAudit;
