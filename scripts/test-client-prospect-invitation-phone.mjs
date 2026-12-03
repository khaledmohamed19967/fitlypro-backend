/**
 * Focused optional-phone contract checks for prospect invitation DTOs and models.
 * Run: node scripts/test-client-prospect-invitation-phone.mjs
 */
import assert from 'node:assert/strict';
import { validateCreateClientProspectInvitation, validateProspectRegistration } from '../src/modules/client-prospect-invitations/client-prospect-invitation.validator.js';
import ClientProspectInvitation from '../src/modules/client-prospect-invitations/client-prospect-invitation.model.js';
import ClientRegistrationRequest from '../src/modules/client-registration-requests/client-registration-request.model.js';
import { applyPhoneContractToValue } from '../src/utils/phone.js';

const createPayload = (phoneFields = {}) => ({ clientName: 'Phone Optional', ...phoneFields });

const suppliedPhone = validateCreateClientProspectInvitation.validate(
    createPayload({ phone: '15551234567' })
);
assert.equal(suppliedPhone.error, undefined, 'valid supplied phone is accepted');
assert.equal(suppliedPhone.value.phone, '15551234567');

for (const phone of [undefined, '', '   ', null]) {
    const input = phone === undefined ? {} : { phone };
    const result = validateCreateClientProspectInvitation.validate(createPayload(input));
    assert.equal(result.error, undefined, `empty phone (${String(phone)}) is accepted`);
    assert.equal(result.value.phone, undefined, 'empty phone normalizes to undefined');
}

const invalidPhone = validateCreateClientProspectInvitation.validate(
    createPayload({ phone: '123' })
);
assert.ok(invalidPhone.error, 'invalid supplied phone is rejected');

for (const phone of [undefined, '', '   ', null]) {
    const phoneFields = phone === undefined ? {} : { phone };
    const result = validateProspectRegistration.validate({
        firstName: 'Test',
        lastName: 'Client',
        email: 'phone-optional@example.com',
        primaryFitnessGoal: 'general_fitness',
        ...phoneFields,
    });
    assert.equal(result.error, undefined, `registration accepts empty phone (${String(phone)})`);
    assert.equal(result.value.phone, undefined, 'registration empty phone normalizes to undefined');
}

const invitation = new ClientProspectInvitation({
    trainerId: '507f1f77bcf86cd799439011',
    clientName: 'Phone Optional',
    tokenHash: 'a'.repeat(64),
    expiresAt: new Date(Date.now() + 60_000),
});
assert.equal(await invitation.validate().then(() => undefined), undefined, 'invitation model accepts missing phone');

const request = new ClientRegistrationRequest({
    invitationId: '507f1f77bcf86cd799439012',
    trainerId: '507f1f77bcf86cd799439011',
    firstName: 'Test',
    lastName: 'Client',
    email: 'phone-optional@example.com',
    primaryFitnessGoal: 'general_fitness',
});
assert.equal(await request.validate().then(() => undefined), undefined, 'registration request model accepts missing phone');

const helperValue = applyPhoneContractToValue(
    { phone: '   ' },
    { message: (message) => ({ message }) },
    { required: false }
);
assert.equal(helperValue.phone, undefined, 'shared phone contract treats whitespace as empty');

console.log('PASS: prospect invitation optional phone contract');
