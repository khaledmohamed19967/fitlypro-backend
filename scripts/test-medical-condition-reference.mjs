/**
 * Medical condition catalog, client persistence, and prospect approval.
 * Real MongoDB service tests (not mocked Mongoose, not HTTP).
 *
 * Run: node scripts/test-medical-condition-reference.mjs
 * Requires APP_DB_URL pointing at a non-production database.
 */
import 'dotenv/config';
import crypto from 'node:crypto';
import mongoose from 'mongoose';
import User from '../src/modules/users/user.model.js';
import HealthReferenceOption from '../src/modules/health-reference/health-reference.model.js';
import { HEALTH_REFERENCE_CATEGORIES } from '../src/modules/health-reference/health-reference.constants.js';
import { HEALTH_REFERENCE_SEED_OPTIONS } from '../src/modules/health-reference/health-reference.seed-data.js';
import healthReferenceService from '../src/modules/health-reference/health-reference.service.js';
import clientService from '../src/modules/clients/client.service.js';
import { validateCreateClient } from '../src/modules/clients/client.validator.js';
import ClientRegistrationRequest from '../src/modules/client-registration-requests/client-registration-request.model.js';
import clientRegistrationRequestService from '../src/modules/client-registration-requests/client-registration-request.service.js';
import ClientProspectInvitation from '../src/modules/client-prospect-invitations/client-prospect-invitation.model.js';
import { CLIENT_PROSPECT_INVITATION_STATUS } from '../src/modules/client-prospect-invitations/client-prospect-invitation.constants.js';
import clientProspectInvitationService from '../src/modules/client-prospect-invitations/client-prospect-invitation.service.js';
import { hashInvitationToken } from '../src/modules/client-invitations/client-invitation.helpers.js';
import { ApiError } from '../src/utils/ApiError.js';

const MEDICAL_SEED = HEALTH_REFERENCE_SEED_OPTIONS.filter(
    (item) => item.category === 'medical_condition'
);

const results = [];
const createdUserIds = [];
const createdRequestIds = [];
const createdProspectIds = [];
const createdOptionIds = [];

const pass = (name) => {
    results.push({ name, ok: true });
    console.log(`PASS: ${name}`);
};
const fail = (name, detail) => {
    results.push({ name, ok: false, detail });
    console.log(`FAIL: ${name} — ${detail}`);
};

const assertSafeDbUrl = (dbUrl) => {
    const parsed = new URL(dbUrl);
    if (
        /prod/i.test(parsed.hostname) ||
        parsed.hostname.toLowerCase().includes('fitlyprocluster')
    ) {
        throw new Error('Refusing to run against a Production MongoDB host');
    }
};

const upsertMissingSeed = async (item) => {
    const result = await HealthReferenceOption.updateOne(
        { category: item.category, code: item.code },
        {
            $setOnInsert: {
                category: item.category,
                code: item.code,
                label: item.label,
                sortOrder: item.sortOrder,
                status: 'active',
            },
        },
        { upsert: true, runValidators: true }
    );
    return result.upsertedCount ? 'created' : 'existing';
};

async function expectApiError(promise, statusCode, label) {
    try {
        await promise;
        fail(label, 'expected rejection');
    } catch (err) {
        if (err instanceof ApiError && err.statusCode === statusCode) {
            pass(label);
        } else {
            fail(label, err?.statusCode ? `${err.statusCode} ${err.message}` : err?.message);
        }
    }
}

const baseClient = (suffix, email) => ({
    firstName: 'Med',
    lastName: 'Client',
    email,
    password: 'testpass123',
    gender: 'female',
    primaryFitnessGoal: 'general_fitness',
    currentWeight: 70,
    targetWeight: 65,
    height: 168,
    experienceLevel: 'beginner',
    programType: 'personal_training',
    sessionsPerWeek: 3,
});

async function main() {
    if (!process.env.APP_DB_URL) {
        throw new Error('APP_DB_URL is required');
    }
    assertSafeDbUrl(process.env.APP_DB_URL);
    await mongoose.connect(process.env.APP_DB_URL);
    if (mongoose.connection.name && /prod/i.test(mongoose.connection.name)) {
        throw new Error('Refusing a production-like database name');
    }

    const suffix = Date.now();
    const trainer = await User.create({
        firstName: 'Med',
        lastName: 'Trainer',
        email: `medcond-trainer-${suffix}@test.com`,
        password: 'testpass123',
        role: 'trainer',
    });
    createdUserIds.push(trainer._id);
    const trainerId = trainer._id.toString();

    if (HEALTH_REFERENCE_CATEGORIES.includes('medical_condition')) {
        pass('Catalog category medical_condition is declared');
    } else {
        fail('Catalog category medical_condition is declared', 'missing from constants');
    }

    if (MEDICAL_SEED.length === 10) {
        pass('Seed defines 10 medical condition options');
    } else {
        fail('Seed defines 10 medical condition options', String(MEDICAL_SEED.length));
    }

    const allergyBefore = await HealthReferenceOption.findOne({
        category: 'allergy',
        code: 'peanuts',
    }).lean();
    const bodyBefore = await HealthReferenceOption.countDocuments({ category: 'body_area' });
    const dietaryBefore = await HealthReferenceOption.countDocuments({
        category: 'dietary_restriction',
    });

    for (const item of MEDICAL_SEED) {
        await upsertMissingSeed(item);
    }
    const afterFirst = await HealthReferenceOption.countDocuments({
        category: 'medical_condition',
        code: { $in: MEDICAL_SEED.map((item) => item.code) },
    });
    for (const item of MEDICAL_SEED) {
        await upsertMissingSeed(item);
    }
    const afterSecond = await HealthReferenceOption.countDocuments({
        category: 'medical_condition',
        code: { $in: MEDICAL_SEED.map((item) => item.code) },
    });
    const allergyAfter = await HealthReferenceOption.findOne({
        category: 'allergy',
        code: 'peanuts',
    }).lean();
    const bodyAfter = await HealthReferenceOption.countDocuments({ category: 'body_area' });
    const dietaryAfter = await HealthReferenceOption.countDocuments({
        category: 'dietary_restriction',
    });

    if (afterFirst === 10 && afterSecond === 10) {
        pass('Medical condition seed is idempotent');
    } else {
        fail('Medical condition seed is idempotent', `first=${afterFirst} second=${afterSecond}`);
    }
    if (
        allergyBefore &&
        allergyAfter &&
        allergyBefore.label === allergyAfter.label &&
        bodyBefore === bodyAfter &&
        dietaryBefore === dietaryAfter
    ) {
        pass('Existing allergy, body-area, and dietary catalogs are unchanged');
    } else {
        fail(
            'Existing allergy, body-area, and dietary catalogs are unchanged',
            `body ${bodyBefore}->${bodyAfter} dietary ${dietaryBefore}->${dietaryAfter}`
        );
    }

    const listed = await healthReferenceService.listHealthReferenceOptions({
        category: 'medical_condition',
    });
    const listedCodes = new Set(listed.map((item) => item.code));
    const missingListed = MEDICAL_SEED.filter((item) => !listedCodes.has(item.code));
    if (
        missingListed.length === 0 &&
        listed.every((item) => item.category === 'medical_condition')
    ) {
        pass('Catalog list returns every active medical condition');
    } else {
        fail(
            'Catalog list returns every active medical condition',
            missingListed.map((item) => item.code).join(',')
        );
    }

    const pcos = await HealthReferenceOption.findOne({
        category: 'medical_condition',
        code: 'pcos',
        status: 'active',
    });
    const diabetes = await HealthReferenceOption.findOne({
        category: 'medical_condition',
        code: 'diabetes',
        status: 'active',
    });
    const noneBaseline = await HealthReferenceOption.findOne({
        category: 'medical_condition',
        code: 'none_healthy_baseline',
        status: 'active',
    });
    const knee = await HealthReferenceOption.findOne({
        category: 'body_area',
        code: 'knee',
        status: 'active',
    });
    if (!pcos || !diabetes || !noneBaseline || !knee) {
        throw new Error('Required catalog rows pcos, diabetes, none_healthy_baseline, and knee are missing');
    }

    const obsoleteDocs = await HealthReferenceOption.find({
        category: 'medical_condition',
        code: {
            $in: [
                'type_1_diabetes',
                'type_2_diabetes',
                'heart_condition',
                'asthma',
                'chronic_respiratory_condition',
                'epilepsy',
                'multiple_sclerosis',
                'gerd',
                'ibs',
                'ibd',
                'kidney_disease',
                'liver_disease',
                'anemia',
            ],
        },
    });
    if (obsoleteDocs.length === 13 && obsoleteDocs.every((d) => d.status === 'inactive')) {
        pass('All 13 obsolete medical conditions are inactive and not deleted');
    } else {
        fail('All 13 obsolete medical conditions are inactive and not deleted', `count=${obsoleteDocs.length}`);
    }

    const dupAgg = await HealthReferenceOption.aggregate([
        { $match: { category: 'medical_condition' } },
        { $group: { _id: { category: '$category', code: '$code' }, count: { $sum: 1 } } },
        { $match: { count: { $gt: 1 } } },
    ]);
    if (dupAgg.length === 0) {
        pass('No duplicate medical_condition (category, code) records exist');
    } else {
        fail('No duplicate medical_condition (category, code) records exist', JSON.stringify(dupAgg));
    }

    const tooLong = validateCreateClient.validate({
        ...baseClient(suffix, `medcond-joi-${suffix}@test.com`),
        medicalConditionOther: 'x'.repeat(501),
    });
    if (tooLong.error) {
        pass('Schema rejects medicalConditionOther over 500 characters');
    } else {
        fail('Schema rejects medicalConditionOther over 500 characters', 'accepted');
    }

    const created = await clientService.createClient(
        {
            ...baseClient(suffix, `medcond-client-${suffix}@test.com`),
            medicalConditions: 'Legacy note stays text',
            medicalConditionOptionIds: [pcos._id.toString(), diabetes._id.toString()],
            medicalConditionOther: '  custom condition  ',
            injuryAreaOptionIds: [knee._id.toString()],
            injuryDetails: 'knee note',
        },
        trainerId
    );
    createdUserIds.push(created.id);
    const stored = await User.findById(created.id);
    const storedIds = (stored.medicalConditionOptionIds ?? []).map((id) => id.toString());
    if (
        storedIds.includes(pcos._id.toString()) &&
        storedIds.includes(diabetes._id.toString()) &&
        stored.medicalConditionOther === 'custom condition' &&
        stored.medicalConditions === 'Legacy note stays text' &&
        (stored.injuryAreaOptionIds ?? []).map((id) => id.toString()).includes(knee._id.toString()) &&
        created.medicalConditionOptions?.some((option) => option.code === 'pcos') &&
        created.medicalConditions === 'Legacy note stays text'
    ) {
        pass('Create persists medical condition ids, custom text, labels, and legacy note');
    } else {
        fail(
            'Create persists medical condition ids, custom text, labels, and legacy note',
            JSON.stringify({
                storedIds,
                other: stored.medicalConditionOther,
                legacy: stored.medicalConditions,
                options: created.medicalConditionOptions,
            })
        );
    }

    await expectApiError(
        clientService.createClient(
            {
                ...baseClient(suffix, `medcond-cross-${suffix}@test.com`),
                medicalConditionOptionIds: [knee._id.toString()],
            },
            trainerId
        ),
        400,
        'Create rejects a body-area id as a medical condition'
    );

    await expectApiError(
        clientService.createClient(
            {
                ...baseClient(suffix, `medcond-unknown-${suffix}@test.com`),
                medicalConditionOptionIds: [new mongoose.Types.ObjectId().toString()],
            },
            trainerId
        ),
        400,
        'Create rejects an unknown medical condition id'
    );

    await expectApiError(
        clientService.createClient(
            {
                ...baseClient(suffix, `medcond-badid-${suffix}@test.com`),
                medicalConditionOptionIds: ['not-an-id'],
            },
            trainerId
        ),
        400,
        'Create rejects a malformed medical condition id'
    );

    const inactive = await HealthReferenceOption.create({
        category: 'medical_condition',
        code: `inactive_med_${suffix}`,
        label: 'Inactive Medical Test',
        status: 'inactive',
        sortOrder: 9999,
    });
    createdOptionIds.push(inactive._id);
    await expectApiError(
        clientService.createClient(
            {
                ...baseClient(suffix, `medcond-inactive-${suffix}@test.com`),
                medicalConditionOptionIds: [inactive._id.toString()],
            },
            trainerId
        ),
        400,
        'Create rejects a newly selected inactive medical condition'
    );

    const kept = await clientService.updateClient(
        created.id,
        { firstName: 'Kept' },
        trainerId
    );
    if (
        kept.firstName === 'Kept' &&
        kept.medicalConditionOptionIds.includes(pcos._id.toString()) &&
        kept.medicalConditionOther === 'custom condition' &&
        kept.medicalConditions === 'Legacy note stays text' &&
        kept.injuryAreaOptionIds.includes(knee._id.toString()) &&
        kept.injuryDetails === 'knee note'
    ) {
        pass('Omitted medical fields preserve selections, custom text, and injuries');
    } else {
        fail('Omitted medical fields preserve selections, custom text, and injuries', JSON.stringify(kept));
    }

    const cleared = await clientService.updateClient(
        created.id,
        { medicalConditionOptionIds: [], medicalConditionOther: '' },
        trainerId
    );
    const clearedDoc = await User.findById(created.id);
    if (
        (cleared.medicalConditionOptionIds ?? []).length === 0 &&
        cleared.medicalConditionOther == null &&
        clearedDoc.medicalConditions === 'Legacy note stays text' &&
        (clearedDoc.injuryAreaOptionIds ?? []).length === 1
    ) {
        pass('Empty medical condition array and text clear only those fields');
    } else {
        fail(
            'Empty medical condition array and text clear only those fields',
            JSON.stringify({
                ids: cleared.medicalConditionOptionIds,
                other: cleared.medicalConditionOther,
                legacy: clearedDoc.medicalConditions,
            })
        );
    }

    const temporary = await HealthReferenceOption.create({
        category: 'medical_condition',
        code: `temp_active_med_${suffix}`,
        label: 'Temporary Active Medical',
        status: 'active',
        sortOrder: 9998,
    });
    createdOptionIds.push(temporary._id);
    await clientService.updateClient(
        created.id,
        { medicalConditionOptionIds: [temporary._id.toString()] },
        trainerId
    );
    temporary.status = 'inactive';
    await temporary.save();
    const preserved = await clientService.updateClient(
        created.id,
        {
            medicalConditionOptionIds: [temporary._id.toString()],
            medicalConditions: 'Legacy note stays text',
        },
        trainerId
    );
    if (preserved.medicalConditionOptionIds.includes(temporary._id.toString())) {
        pass('Update keeps an inactive medical condition that is already assigned');
    } else {
        fail('Update keeps an inactive medical condition that is already assigned', JSON.stringify(preserved.medicalConditionOptionIds));
    }

    await expectApiError(
        clientService.updateClient(
            created.id,
            { medicalConditionOptionIds: [knee._id.toString(), temporary._id.toString()] },
            trainerId
        ),
        400,
        'Update still rejects a newly added id from another category'
    );
    const afterReject = await User.findById(created.id);
    if (
        (afterReject.medicalConditionOptionIds ?? []).map((id) => id.toString()).includes(temporary._id.toString()) &&
        afterReject.medicalConditions === 'Legacy note stays text'
    ) {
        pass('Rejected update does not clear the existing medical selection');
    } else {
        fail('Rejected update does not clear the existing medical selection', 'selection changed');
    }

    const detail = await clientService.getClientById(created.id, trainerId);
    if (
        Array.isArray(detail.medicalConditionOptionIds) &&
        detail.medicalConditionOptions?.some((option) => option.id === temporary._id.toString()) &&
        detail.medicalConditions === 'Legacy note stays text' &&
        detail.injuryAreaOptions?.some((option) => option.code === 'knee')
    ) {
        pass('Client detail returns medical condition ids, labels, legacy text, and injuries');
    } else {
        fail('Client detail returns medical condition ids, labels, legacy text, and injuries', 'missing fields');
    }

    const prospectRaw = crypto.randomBytes(32).toString('hex');
    const prospectInvite = await ClientProspectInvitation.create({
        trainerId: trainer._id,
        clientName: 'Prospect Med',
        phone: '15550001881',
        tokenHash: hashInvitationToken(prospectRaw),
        status: CLIENT_PROSPECT_INVITATION_STATUS.PENDING,
        expiresAt: new Date(Date.now() + 86400000),
    });
    createdProspectIds.push(prospectInvite._id);
    const registered = await clientProspectInvitationService.registerFromProspectInvitation(
        prospectRaw,
        {
            firstName: 'Prospect',
            lastName: 'Med',
            email: `medcond-prospect-${suffix}@test.com`,
            primaryFitnessGoal: 'general_fitness',
            medicalConditions: 'Prospect legacy note',
            medicalConditionOptionIds: [pcos._id.toString()],
            medicalConditionOther: 'prospect custom',
            injuryAreaOptionIds: [knee._id.toString()],
        }
    );
    createdRequestIds.push(registered.registrationRequestId);
    const requestDoc = await ClientRegistrationRequest.findById(registered.registrationRequestId);
    const requestIds = (requestDoc.medicalConditionOptionIds ?? []).map((id) => id.toString());
    if (
        requestIds.includes(pcos._id.toString()) &&
        requestDoc.medicalConditionOther === 'prospect custom' &&
        requestDoc.medicalConditions === 'Prospect legacy note'
    ) {
        pass('Prospect registration persists medical condition ids, custom text, and legacy note');
    } else {
        fail('Prospect registration persists medical condition ids, custom text, and legacy note', 'request mismatch');
    }

    const bareRaw = crypto.randomBytes(32).toString('hex');
    const bareInvite = await ClientProspectInvitation.create({
        trainerId: trainer._id,
        clientName: 'Prospect Bare',
        phone: '15550001882',
        tokenHash: hashInvitationToken(bareRaw),
        status: CLIENT_PROSPECT_INVITATION_STATUS.PENDING,
        expiresAt: new Date(Date.now() + 86400000),
    });
    createdProspectIds.push(bareInvite._id);
    const bare = await clientProspectInvitationService.registerFromProspectInvitation(bareRaw, {
        firstName: 'Prospect',
        lastName: 'Bare',
        email: `medcond-bare-${suffix}@test.com`,
        primaryFitnessGoal: 'general_fitness',
        medicalConditions: 'Only legacy',
    });
    createdRequestIds.push(bare.registrationRequestId);
    const bareDoc = await ClientRegistrationRequest.findById(bare.registrationRequestId);
    if (
        (bareDoc.medicalConditionOptionIds ?? []).length === 0 &&
        bareDoc.medicalConditionOther == null &&
        bareDoc.medicalConditions === 'Only legacy'
    ) {
        pass('Prospect registration without the new fields stays valid');
    } else {
        fail('Prospect registration without the new fields stays valid', 'unexpected medical fields');
    }

    const approved = await clientRegistrationRequestService.approve(
        registered.registrationRequestId.toString(),
        trainerId
    );
    createdUserIds.push(approved.clientId);
    const approvedUser = await User.findById(approved.clientId);
    const approvedDetail = await clientService.getClientById(approved.clientId, trainerId);
    const approvedIds = (approvedUser.medicalConditionOptionIds ?? []).map((id) => id.toString());
    if (
        approvedIds.includes(pcos._id.toString()) &&
        approvedUser.medicalConditionOther === 'prospect custom' &&
        approvedUser.medicalConditions === 'Prospect legacy note' &&
        (approvedUser.injuryAreaOptionIds ?? []).map((id) => id.toString()).includes(knee._id.toString()) &&
        approvedDetail.medicalConditionOptions?.some((option) => option.code === 'pcos')
    ) {
        pass('Approval copies medical conditions, custom text, legacy note, and injuries');
    } else {
        fail(
            'Approval copies medical conditions, custom text, legacy note, and injuries',
            JSON.stringify({
                ids: approvedIds,
                other: approvedUser.medicalConditionOther,
                legacy: approvedUser.medicalConditions,
            })
        );
    }

    const requestView = await clientRegistrationRequestService.getById(
        bare.registrationRequestId.toString(),
        trainerId
    );
    if (
        Array.isArray(requestView.medicalConditionOptionIds) &&
        Array.isArray(requestView.medicalConditionOptions) &&
        requestView.medicalConditionOther == null &&
        requestView.medicalConditions === 'Only legacy'
    ) {
        pass('Registration detail serializes the new fields without dropping the legacy note');
    } else {
        fail('Registration detail serializes the new fields without dropping the legacy note', 'detail mismatch');
    }
}

main()
    .catch((err) => {
        console.error(err);
        process.exitCode = 1;
    })
    .finally(async () => {
        if (mongoose.connection.readyState) {
            if (createdUserIds.length) {
                await User.deleteMany({ _id: { $in: createdUserIds } });
            }
            if (createdRequestIds.length) {
                await ClientRegistrationRequest.deleteMany({ _id: { $in: createdRequestIds } });
            }
            if (createdProspectIds.length) {
                await ClientProspectInvitation.deleteMany({ _id: { $in: createdProspectIds } });
            }
            if (createdOptionIds.length) {
                await HealthReferenceOption.deleteMany({ _id: { $in: createdOptionIds } });
            }
            await mongoose.disconnect();
        }
        const failed = results.filter((item) => !item.ok);
        console.log(`\n${results.length - failed.length}/${results.length} passed`);
        if (failed.length || process.exitCode) process.exitCode = 1;
    });
