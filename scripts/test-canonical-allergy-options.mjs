/**
 * Canonical allergy catalog + none/other selection checks. No database.
 * Run: node scripts/test-canonical-allergy-options.mjs
 */
import assert from 'node:assert/strict';
import {
    CANONICAL_ALLERGY_CATALOG_OPTIONS,
    CANONICAL_ALLERGY_FOOD_CODES,
    CANONICAL_ALLERGY_VALUES,
} from '../src/modules/health-reference/canonical-allergy-options.js';
import { HEALTH_REFERENCE_SEED_OPTIONS } from '../src/modules/health-reference/health-reference.seed-data.js';
import { CLIENT_ASSESSMENT_CURRENT_ALLERGIES } from '../src/modules/client-assessments/client-assessment.constants.js';
import { allergyNoneConflictsWithSelection } from '../src/modules/health-reference/allergy-selection.js';
import { ASSESSMENT_ALLERGY_CATALOG_CODES } from '../src/modules/client-assessments/client-assessment.profile-sync.js';

const results = [];
const check = (name, fn) => {
    try {
        fn();
        results.push(true);
        console.log(`PASS: ${name}`);
    } catch (error) {
        results.push(false);
        console.log(`FAIL: ${name} — ${error?.message ?? error}`);
    }
};

check('canonical allergy values match current Client Assessment codes', () => {
    assert.deepEqual([...CANONICAL_ALLERGY_VALUES], [...CLIENT_ASSESSMENT_CURRENT_ALLERGIES]);
});

check('seed allergy rows use the canonical codes and labels', () => {
    const allergies = HEALTH_REFERENCE_SEED_OPTIONS.filter((item) => item.category === 'allergy');
    assert.equal(allergies.length, CANONICAL_ALLERGY_CATALOG_OPTIONS.length);
    for (const expected of CANONICAL_ALLERGY_CATALOG_OPTIONS) {
        const row = allergies.find((item) => item.code === expected.code);
        assert.ok(row, expected.code);
        assert.equal(row.label, expected.label);
        assert.equal(row.labelAr, expected.labelAr);
        assert.equal(row.sortOrder, expected.sortOrder);
    }
});

check('assessment food codes map 1:1 onto catalog food codes', () => {
    assert.deepEqual(
        Object.keys(ASSESSMENT_ALLERGY_CATALOG_CODES).sort(),
        [...CANONICAL_ALLERGY_FOOD_CODES].sort()
    );
    for (const code of CANONICAL_ALLERGY_FOOD_CODES) {
        assert.equal(ASSESSMENT_ALLERGY_CATALOG_CODES[code], code);
    }
    assert.equal(ASSESSMENT_ALLERGY_CATALOG_CODES.none, undefined);
    assert.equal(ASSESSMENT_ALLERGY_CATALOG_CODES.other, undefined);
});

check('none is exclusive and other can combine with catalog allergies', () => {
    assert.equal(
        allergyNoneConflictsWithSelection({ codes: ['none'], customAllergies: [] }),
        false
    );
    assert.equal(
        allergyNoneConflictsWithSelection({
            codes: ['none', 'peanuts'],
            customAllergies: [],
        }),
        true
    );
    assert.equal(
        allergyNoneConflictsWithSelection({
            codes: ['none'],
            customAllergies: ['Kiwi'],
        }),
        true
    );
    assert.equal(
        allergyNoneConflictsWithSelection({
            codes: ['peanuts', 'other'],
            customAllergies: ['Kiwi'],
        }),
        false
    );
});

const failed = results.filter((item) => !item).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
if (failed) process.exitCode = 1;
