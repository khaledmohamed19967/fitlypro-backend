export const LEGACY_UPLOAD_PROTOCOL = 'legacy-direct';
export const LEGACY_UPLOAD_ORIGINS = Object.freeze(['backfill', 'live_issuance']);
export const LEGACY_UPLOAD_RECORD_STATES = Object.freeze(['captured', 'unresolved']);
export const LEGACY_UPLOAD_BACKFILL_STATES = Object.freeze([
    'pending',
    'running',
    'completed',
    'completed_with_unresolved',
    'failed',
]);
export const LEGACY_UPLOAD_FINDING_STATES = Object.freeze(['unresolved', 'resolved']);
export const LEGACY_UPLOAD_FINDING_SCHEMA_VERSION = 1;
export const LEGACY_UPLOAD_BACKFILL_JOB_KEY = 'client-files-legacy-upload-ledger';
export const LEGACY_UPLOAD_BACKFILL_PAGE_SIZE = 25;

export const LEGACY_UPLOAD_FINDING_CODES = Object.freeze([
    'missing_storage_key',
    'missing_folder_field',
    'malformed_storage_key',
    'duplicate_source_storage_key',
    'conflicting_existing_ledger',
    'missing_trainer_id',
    'missing_client_id',
    'missing_source_file_id',
    'malformed_owner_id',
    'dangling_trainer_reference',
    'dangling_client_reference',
    'dangling_folder_reference',
    'client_trainer_mismatch',
    'folder_ownership_mismatch',
    'unknown_upload_status',
]);
