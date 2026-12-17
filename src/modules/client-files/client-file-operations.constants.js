export const UPLOAD_ATTEMPT_STATES = Object.freeze([
    'issued', 'object_verified', 'promotion_pending', 'promoted', 'expired',
    'failed', 'outcome_unknown', 'source_mismatch',
]);

export const UPLOAD_ATTEMPT_TRANSITIONS = Object.freeze({
    issued: ['object_verified', 'promotion_pending', 'expired', 'failed', 'outcome_unknown'],
    object_verified: ['promotion_pending', 'failed'],
    promotion_pending: ['promoted', 'source_mismatch', 'outcome_unknown', 'failed'],
    outcome_unknown: ['object_verified', 'promotion_pending', 'promoted', 'source_mismatch', 'failed', 'expired'],
    promoted: [], expired: [], failed: [], source_mismatch: [],
});

export const PROMOTION_OPERATION_STATES = Object.freeze([
    'allocated', 'copying', 'verified', 'source_mismatch', 'outcome_unknown', 'destination_fenced',
]);

export const PROMOTION_OPERATION_TRANSITIONS = Object.freeze({
    allocated: ['copying', 'destination_fenced', 'outcome_unknown'],
    copying: ['verified', 'source_mismatch', 'outcome_unknown', 'destination_fenced'],
    outcome_unknown: ['verified', 'destination_fenced', 'source_mismatch'],
    verified: ['destination_fenced'],
    source_mismatch: ['destination_fenced'], destination_fenced: [],
});

export const DELETION_OPERATION_STATES = Object.freeze([
    'claimed', 'enumerating', 'fencing', 'metadata_pending', 'completed', 'outcome_unknown', 'failed',
]);

export const DELETION_OPERATION_TRANSITIONS = Object.freeze({
    claimed: ['enumerating', 'failed', 'outcome_unknown'],
    enumerating: ['fencing', 'failed', 'outcome_unknown'],
    fencing: ['metadata_pending', 'failed', 'outcome_unknown'],
    outcome_unknown: ['enumerating', 'fencing', 'metadata_pending', 'failed'],
    metadata_pending: ['completed', 'outcome_unknown', 'failed'],
    completed: [], failed: ['enumerating', 'fencing'],
});

export const DELETION_ITEM_STATES = Object.freeze([
    'pending', 'writing_tombstone', 'legacy_deleting', 'verified', 'legacy_deleted', 'outcome_unknown', 'failed',
]);

export const DELETION_ITEM_TRANSITIONS = Object.freeze({
    pending: ['writing_tombstone', 'legacy_deleting', 'failed'],
    writing_tombstone: ['verified', 'outcome_unknown', 'failed'],
    legacy_deleting: ['legacy_deleted', 'outcome_unknown', 'failed'],
    outcome_unknown: ['verified', 'legacy_deleted', 'writing_tombstone', 'legacy_deleting', 'failed'],
    failed: ['writing_tombstone', 'legacy_deleting'],
    verified: [], legacy_deleted: [],
});

export const assertStateTransition = (transitions, from, to, label) => {
    if (!transitions[from]?.includes(to)) {
        throw new Error(`Invalid ${label} state transition: ${from} -> ${to}`);
    }
};
