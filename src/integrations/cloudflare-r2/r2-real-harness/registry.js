import { randomUUID } from 'node:crypto';
import { NAMESPACE_ROOT } from './constants.js';

/**
 * Tracks exact object keys created in the current run for safe cleanup.
 */
export class RunRegistry {
    /**
     * @param {string} [runId]
     */
    constructor(runId = randomUUID()) {
        this.runId = runId;
        /** @type {string} */
        this.namespace = `${NAMESPACE_ROOT}/${runId}/`;
        /** @type {Map<string, { kind: string, retain?: boolean, note?: string }>} */
        this.keys = new Map();
    }

    /**
     * @param {string} key
     * @param {'staging'|'promotion'|'tombstone'} kind
     * @param {{ retain?: boolean, note?: string }} [meta]
     */
    track(key, kind, meta = {}) {
        if (!key.startsWith(this.namespace)) {
            throw new Error(`Refusing to track key outside run namespace: ${key}`);
        }
        this.keys.set(key, { kind, ...meta });
    }

    /**
     * @param {string} suffix relative path after namespace (no leading slash)
     */
    key(suffix) {
        const cleaned = String(suffix || '').replace(/^\/+/, '');
        if (!cleaned || cleaned.includes('..')) {
            throw new Error('Invalid harness key suffix');
        }
        return `${this.namespace}${cleaned}`;
    }

    /** Keys eligible for automated deletion (not tombstones, not retained). */
    deletableKeys() {
        return [...this.keys.entries()]
            .filter(([, meta]) => meta.kind !== 'tombstone' && !meta.retain)
            .map(([key]) => key);
    }

    retainedKeys() {
        return [...this.keys.entries()]
            .filter(([, meta]) => meta.kind === 'tombstone' || meta.retain)
            .map(([key, meta]) => ({ key, ...meta }));
    }
}