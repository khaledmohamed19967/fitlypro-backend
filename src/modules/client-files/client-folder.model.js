import mongoose from 'mongoose';

const clientFolderSchema = new mongoose.Schema(
    {
        trainer: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'User',
            required: [true, 'Trainer is required'],
        },
        client: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'User',
            required: [true, 'Client is required'],
        },
        name: {
            type: String,
            required: [true, 'Folder name is required'],
            trim: true,
            minlength: [1, 'Folder name cannot be empty'],
            maxlength: [100, 'Folder name cannot exceed 100 characters'],
        },
        parent: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'ClientFolder',
            default: null,
        },
        deletionStatus: {
            type: String,
            enum: ['active', 'deleting'],
            required: true,
            default: 'active',
        },
        deletionAttemptId: {
            type: String,
            default: null,
            select: false,
        },
        /** Incremented transactionally by child/move operations to coordinate
         * with subtree deletion claims across application instances. */
        mutationVersion: {
            type: Number,
            required: true,
            default: 0,
            min: 0,
        },
    },
    {
        timestamps: true,
        toJSON: {
            transform(_document, result) {
                delete result.deletionAttemptId;
                delete result.mutationVersion;
                return result;
            },
        },
    }
);

clientFolderSchema.pre('validate', function preventSelfParenting() {
    if (this.parent != null && this._id && this.parent.equals(this._id)) {
        this.invalidate('parent', 'A folder cannot be its own parent');
    }
});

clientFolderSchema.index(
    { trainer: 1, client: 1, parent: 1, createdAt: -1 },
    { name: 'trainer_1_client_1_parent_1_createdAt_-1' }
);

const ClientFolder = mongoose.model('ClientFolder', clientFolderSchema);

export default ClientFolder;
