import assert from 'node:assert/strict';
import {
    captureSubscriptionUpdateState,
    matchesSubscriptionUpdateState,
    resolveSubscriptionUpdateEligibility,
    SUBSCRIPTION_UPDATE_ERROR_CODES as CODES,
} from '../src/modules/client-subscriptions/client-subscription-update.helpers.js';
import { buildSubscriptionEndDate } from '../src/modules/client-subscriptions/client-subscription.helpers.js';
import { validateUpdateSubscription } from '../src/modules/client-subscriptions/client-subscription.validator.js';

const NOW = new Date('2026-12-03T23:59:59.999Z');
const endingIn = (offsetDays, overrides = {}) => {
    const endDay = new Date(
        Date.UTC(NOW.getUTCFullYear(), NOW.getUTCMonth(), NOW.getUTCDate() + offsetDays)
    );
    const startDate = new Date(
        Date.UTC(endDay.getUTCFullYear(), endDay.getUTCMonth() - 1, endDay.getUTCDate())
    );
    return {
        status: 'active',
        packageDuration: '1_month',
        startDate,
        endDate: endDay,
        ...overrides,
    };
};

const expectCode = (name, subscription, code) => {
    const result = resolveSubscriptionUpdateEligibility(subscription, NOW);
    assert.equal(result.eligible, false, `${name}: expected ineligible`);
    assert.equal(result.code, code, `${name}: error code`);
    console.log(`PASS: ${name}`);
};

expectCode('more than 7 UTC days is not editable', endingIn(8), CODES.NOT_EDITABLE_YET);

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

for (const days of [7, 1, 0]) {
    const result = resolveSubscriptionUpdateEligibility(endingIn(days), NOW);
    assert.equal(result.eligible, true);
    assert.equal(result.daysUntilEnd, days);
    console.log(`PASS: ${days} day${days === 1 ? '' : 's'} remaining is editable`);
}
expectCode('expired yesterday is rejected', endingIn(-1), CODES.ALREADY_EXPIRED);
expectCode(
    'completed subscription is rejected',
    endingIn(0, { status: 'completed' }),
    CODES.COMPLETED
);
expectCode(
    'cancelled subscription is rejected',
    endingIn(0, { status: 'cancelled' }),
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
