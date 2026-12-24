/**
 * Lightweight health-reference localization checks. No database, no HTTP server.
 * Run: node scripts/test-health-reference-localization.mjs
 */
import assert from 'node:assert/strict';
import { HEALTH_REFERENCE_SEED_OPTIONS } from '../src/modules/health-reference/health-reference.seed-data.js';
import {
    computeUnmappedLegacyStrings,
    mapHealthReferenceOptionToPublic,
    mapOrderedHealthOptions,
} from '../src/modules/health-reference/health-reference.helpers.js';
import {
    HEALTH_REFERENCE_ARABIC_LABELS,
    findHealthReferenceOptionsMissingArabic,
    getRequestLocale,
    localizeHealthReferenceLabel,
    resolveHealthReferenceLocale,
} from '../src/modules/health-reference/health-reference.locale.js';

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

const fakeReq = ({ language, acceptLanguage } = {}) => ({
    query: language === undefined ? {} : { language },
    headers: acceptLanguage ? { 'accept-language': acceptLanguage } : {},
    get(name) {
        return this.headers[String(name).toLowerCase()];
    },
});

check('every seed option has an Arabic label', () => {
    for (const item of HEALTH_REFERENCE_SEED_OPTIONS) {
        const key = `${item.category}:${item.code}`;
        assert.equal(typeof item.labelAr, 'string', key);
        assert.equal(HEALTH_REFERENCE_ARABIC_LABELS[key], item.labelAr, key);
        assert.ok(item.labelAr.trim(), key);
        assert.notEqual(item.labelAr, item.label, key);
    }
    assert.equal(
        Object.keys(HEALTH_REFERENCE_ARABIC_LABELS).length,
        HEALTH_REFERENCE_SEED_OPTIONS.length
    );
    assert.equal(HEALTH_REFERENCE_SEED_OPTIONS.length, 49);
});

check('English mapping preserves stored labels and stable codes', () => {
    const peanut = HEALTH_REFERENCE_SEED_OPTIONS.find((item) => item.code === 'peanuts');
    const mapped = mapHealthReferenceOptionToPublic(
        { _id: 'abc', ...peanut },
        'en'
    );
    assert.equal(mapped.code, 'peanuts');
    assert.equal(mapped.label, 'Peanut Allergy');
    assert.equal(mapped.category, 'allergy');
});

check('Arabic mapping localizes labels and keeps codes', () => {
    const hypertension = HEALTH_REFERENCE_SEED_OPTIONS.find(
        (item) => item.code === 'hypertension'
    );
    const mapped = mapHealthReferenceOptionToPublic(
        { _id: 'abc', ...hypertension },
        'ar'
    );
    assert.equal(mapped.code, 'hypertension');
    assert.equal(mapped.label, 'ارتفاع ضغط الدم');
    assert.equal(mapped.category, 'medical_condition');
});

check('missing Arabic translation falls back to the stored English label', () => {
    assert.equal(
        localizeHealthReferenceLabel(
            { category: 'allergy', code: 'custom_seed', label: 'Custom Seed' },
            'ar'
        ),
        'Custom Seed'
    );
});

check('query language wins over Accept-Language', () => {
    assert.equal(
        resolveHealthReferenceLocale(
            fakeReq({ language: 'ar', acceptLanguage: 'en-US,en;q=0.9' })
        ),
        'ar'
    );
});

check('Accept-Language selects Arabic when query language is absent', () => {
    assert.equal(
        resolveHealthReferenceLocale(fakeReq({ acceptLanguage: 'ar-SA,ar;q=0.9,en;q=0.8' })),
        'ar'
    );
});

check('unsupported locales fall back to English', () => {
    assert.equal(resolveHealthReferenceLocale(fakeReq({ language: 'fr' })), 'en');
    assert.equal(
        resolveHealthReferenceLocale(fakeReq({ acceptLanguage: 'fr-FR,de;q=0.8' })),
        'en'
    );
    assert.equal(resolveHealthReferenceLocale(fakeReq()), 'en');
});

check('default mapper calls remain English for existing consumers', () => {
    const mapped = mapHealthReferenceOptionToPublic({
        _id: 'abc',
        category: 'allergy',
        code: 'peanuts',
        label: 'Peanut Allergy',
    });
    assert.equal(mapped.label, 'Peanut Allergy');
});

check('ordered hydration localizes labels and keeps ids', () => {
    const byId = new Map([
        [
            'abc',
            {
                _id: 'abc',
                category: 'allergy',
                code: 'peanuts',
                label: 'Peanut Allergy',
            },
        ],
    ]);
    const arabic = mapOrderedHealthOptions(['abc'], byId, 'ar');
    assert.equal(arabic[0].id, 'abc');
    assert.equal(arabic[0].code, 'peanuts');
    assert.equal(arabic[0].label, 'حساسية الفول السوداني');
});

check('legacy unmapped matching still uses stored English labels', () => {
    const englishOptions = [
        { code: 'peanuts', label: 'Peanut Allergy' },
    ];
    assert.deepEqual(
        computeUnmappedLegacyStrings(['Peanut Allergy', 'Custom Mix'], englishOptions),
        ['Custom Mix']
    );
});

check('database-managed options without Arabic translations are detected', () => {
    const missing = findHealthReferenceOptionsMissingArabic([
        { category: 'allergy', code: 'peanuts', label: 'Peanut Allergy' },
        { category: 'allergy', code: 'custom_seed', label: 'Custom Seed' },
    ]);
    assert.equal(missing.length, 1);
    assert.equal(missing[0].code, 'custom_seed');
});

check('attached request locale is reused by consumers', () => {
    assert.equal(getRequestLocale({ locale: 'ar', query: { language: 'en' } }), 'ar');
    assert.equal(
        getRequestLocale(fakeReq({ language: 'ar', acceptLanguage: 'en' })),
        'ar'
    );
});

const failed = results.filter((item) => !item).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
if (failed) process.exitCode = 1;
