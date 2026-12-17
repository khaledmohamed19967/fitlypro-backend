import assert from 'node:assert/strict';
import {
    captureSubscriptionUpdateState,
    matchesSubscriptionUpdateState,
    resolveSubscriptionUpdateEligibility,
    SUBSCRIPTION_UPDATE_ERROR_CODES as CODES,
} from '../src/modules/client-subscriptions/client-subscription-update.helpers.js';
import { buildSubscriptionEndDate } from '../src/modules/client-subscriptions/client-subscription.helpers.js';
import { validateUpdateSubscription } from '../src/modules/client-subscriptions/client-subscription.validator.js';

const NOW = new Date('2026-12-10T23:59:59.999Z');
const startedDaysAgo = (daysAgo, overrides = {}) => {
    const startDate = new Date(Date.UTC(
        NOW.getUTCFullYear(), NOW.getUTCMonth(), NOW.getUTCDate() - daysAgo
    ));
    return {
        status: 'active',
        packageDuration: '1_month',
        startDate,
        endDate: buildSubscriptionEndDate({ packageDuration: '1_month', startDate }),
        ...overrides,
    };
};

const expectCode = (name, subscription, code) => {
    const result = resolveSubscriptionUpdateEligibility(subscription, NOW);
    assert.equal(result.eligible, false, `${name}: expected ineligible`);
    assert.equal(result.code, code, `${name}: error code`);
    console.log(`PASS: ${name}`);
};

const startToday = resolveSubscriptionUpdateEligibility(startedDaysAgo(0), NOW);
assert.equal(startToday.eligible, true, 'start date today is eligible');
assert.equal(startToday.daysSinceStart, 0);
console.log('PASS: start date today is eligible');

for (const days of [6]) {
    const result = resolveSubscriptionUpdateEligibility(startedDaysAgo(days), NOW);
    assert.equal(result.eligible, true);
    assert.equal(result.daysSinceStart, days);
    console.log(`PASS: start date ${days} days ago is eligible`);
}

expectCode(
    'start date seven calendar days ago is outside the first seven dates',
    startedDaysAgo(7),
    CODES.EDIT_WINDOW_EXPIRED
);
const seventhCalendarDate = resolveSubscriptionUpdateEligibility(
    startedDaysAgo(6),
    new Date('2026-12-09T23:59:59.999Z')
);
assert.equal(seventhCalendarDate.eligible, true);
console.log('PASS: Dec 3 through Dec 9 are seven eligible calendar dates');
expectCode(
    'start date eight days ago is outside the edit window',
    startedDaysAgo(8),
    CODES.EDIT_WINDOW_EXPIRED
);
expectCode(
    'future start date is not eligible',
    startedDaysAgo(-1),
    CODES.EDIT_WINDOW_EXPIRED
);
expectCode(
    'missing start date is rejected safely',
    startedDaysAgo(0, { startDate: null }),
    CODES.INVALID_START_DATE
);
expectCode(
    'invalid start date is rejected safely',
    startedDaysAgo(0, { startDate: 'not-a-date' }),
    CODES.INVALID_START_DATE
);
const createdAtDoesNotControlEligibility = resolveSubscriptionUpdateEligibility(
    startedDaysAgo(6, { createdAt: new Date('2020-01-01T00:00:00Z') }),
    NOW
);
assert.equal(createdAtDoesNotControlEligibility.eligible, true);
console.log('PASS: startDate controls eligibility instead of createdAt');

const concurrencyState = {
    _id: 'subscription-1',
    __v: 4,
    packageDuration: '1_month',
    startDate: new Date('2026-11-03T13:45:12.345Z'),
    endDate: new Date('2026-12-03T13:45:12.345Z'),
};
const capturedState = captureSubscriptionUpdateState(concurrencyState);
assert.equal(matchesSubscriptionUpdateState(concurrencyState, capturedState), true);
assert.equal(matchesSubscriptionUpdateState({
    ...concurrencyState,
    __v: 5,
    packageDuration: '3_months',
}, capturedState), false);
console.log('PASS: concurrent transaction retry detects subscription state changes');

expectCode(
    'already expired subscription is rejected',
    startedDaysAgo(39),
    CODES.ALREADY_EXPIRED
);
expectCode(
    'completed subscription is rejected',
    startedDaysAgo(0, { status: 'completed' }),
    CODES.COMPLETED
);
expectCode(
    'cancelled subscription is rejected',
    startedDaysAgo(0, { status: 'cancelled' }),
    CODES.CANCELLED
);
expectCode(
    'ongoing subscription has no expiry eligibility',
    { status: 'active', packageDuration: 'ongoing', startDate: new Date('2026-01-01Z'), endDate: null },
    CODES.ONGOING_NOT_ELIGIBLE
);

const originalStart = new Date('2026-11-03T13:45:12.345Z');
assert.equal(
    buildSubscriptionEndDate({ packageDuration: '3_months', startDate: originalStart }).toISOString(),
    '2027-02-03T13:45:12.345Z'
);
assert.equal(
    buildSubscriptionEndDate({ packageDuration: 'ongoing', startDate: originalStart }),
    null
);
assert.equal(
    buildSubscriptionEndDate({ packageDuration: '1_month', startDate: new Date('2025-01-31T00:00:00.000Z') }).toISOString(),
    '2025-03-03T00:00:00.000Z'
);
console.log('PASS: end date derives from original timestamp and preserves UTC month-end rollover');

const validate = (body) => {
    const req = { body };
    let calledNext = false;
    try {
        validateUpdateSubscription(req, {}, () => { calledNext = true; });
        return { accepted: calledNext, value: req.body };
    } catch (error) {
        return { accepted: false, error };
    }
};

assert.deepEqual(validate({ packageDuration: '3_months' }), {
    accepted: true,
    value: { packageDuration: '3_months' },
});
for (const field of ['startDate', 'endDate', 'status', 'trainerId', 'clientId', 'unknown']) {
    const result = validate({ packageDuration: '3_months', [field]: 'x' });
    assert.equal(result.accepted, false, `${field} must be rejected`);
}
const invalidDuration = validate({ packageDuration: '4_weeks' });
assert.equal(invalidDuration.error.errors[0].code, CODES.INVALID_DURATION);
console.log('PASS: PATCH payload accepts only packageDuration and returns stable duration code');
