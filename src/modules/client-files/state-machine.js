import mongoose from 'mongoose';
import { assertStateTransition } from './client-file-operations.constants.js';

export const addStateMachine = (schema, { field = 'state', transitions, label }) => {
    schema.post('init', (document) => {
        document.$locals.persistedState = document[field];
    });

    schema.pre('validate', function validateStateChange() {
        const persisted = this.$locals.persistedState;
        if (persisted !== undefined && persisted !== this[field]) {
            try {
                assertStateTransition(transitions, persisted, this[field], label);
            } catch (error) {
                this.invalidate(field, error.message);
            }
        }
    });

    schema.post('save', (document) => {
        document.$locals.persistedState = document[field];
    });

    schema.methods.transitionTo = function transitionTo(nextState) {
        assertStateTransition(transitions, this[field], nextState, label);
        this[field] = nextState;
        if (this.version !== undefined) this.version += 1;
        return this;
    };

    schema.statics.transitionById = async function transitionById({
        filter,
        from,
        to,
        version,
        session,
        set = {},
    }) {
        assertStateTransition(transitions, from, to, label);
        const result = await this.updateOne(
            { ...filter, [field]: from, version },
            { $set: { ...set, [field]: to }, $inc: { version: 1 } },
            { session, runValidators: true }
        );
        if (result.matchedCount !== 1) throw new Error(`${label} state/version changed concurrently`);
        return this.findOne({ _id: filter._id }).session(session || null);
    };
};

export const sanitizedFailureCategory = {
    type: String,
    default: null,
    validate: {
        validator(value) {
            return value == null || /^[A-Z][A-Z0-9_]{0,63}$/.test(value);
        },
        message: 'Failure category must be a sanitized code',
    },
};

export const objectIdRef = (ref, { nullable = false, immutable = false } = {}) => ({
    type: mongoose.Schema.Types.ObjectId,
    ref,
    required: !nullable,
    default: nullable ? null : undefined,
    immutable,
});
