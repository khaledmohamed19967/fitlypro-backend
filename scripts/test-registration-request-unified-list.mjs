/**
 * Read-only, database-free checks for the unified registration inbox list.
 * Run: node scripts/test-registration-request-unified-list.mjs
 */
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import ClientProspectInvitation from '../src/modules/client-prospect-invitations/client-prospect-invitation.model.js';
import ClientRegistrationRequest from '../src/modules/client-registration-requests/client-registration-request.model.js';
import clientRegistrationRequestService from '../src/modules/client-registration-requests/client-registration-request.service.js';

const now = Date.now();
const trainerA = new mongoose.Types.ObjectId();
const trainerB = new mongoose.Types.ObjectId();
const id = () => new mongoose.Types.ObjectId();
const registrationRequests = [];
const prospectInvitations = [];

const makeRequest = (approvalStatus, firstName, offsetMs, trainerId = trainerA) => {
    const request = {
        _id: id(),
        invitationId: id(),
        trainerId,
        firstName,
        lastName: 'Client',
        email: `${firstName.toLowerCase()}@example.test`,
        primaryFitnessGoal: 'general_fitness',
        approvalStatus,
        createdAt: new Date(now - offsetMs),
    };
    registrationRequests.push(request);
    return request;
};

const makeInvitation = (
    clientName,
    offsetMs,
    { trainerId = trainerA, status = 'pending', expiresAt = new Date(now + 60_000) } = {}
) => {
    const invitation = {
        _id: id(),
        trainerId,
        clientName,
        phone: null,
        status,
        expiresAt,
        createdAt: new Date(now - offsetMs),
    };
    prospectInvitations.push(invitation);
    return invitation;
};

const pending = makeRequest('pending', 'Pending', 2_000);
makeRequest('approved', 'Approved', 4_000);
makeRequest('rejected', 'Rejected', 6_000);
const needleRequest = makeRequest('pending', 'NeedleRequest', 8_000);
const submittedInvitation = makeInvitation('Already Submitted', 9_000);
needleRequest.invitationId = submittedInvitation._id;

const needleInvitation = makeInvitation('Needle Invitation', 1_000);
makeInvitation('Other Invitation', 10_000);
makeInvitation('Expired Invitation', 11_000, {
    expiresAt: new Date(now - 1_000),
});
makeInvitation('Revoked Invitation', 12_000, { status: 'revoked' });
makeInvitation('Used Invitation', 13_000, { status: 'used' });
makeInvitation('Other Trainer Invitation', 14_000, { trainerId: trainerB });
makeRequest('pending', 'OtherTrainerRequest', 15_000, trainerB);

const matchesValue = (actual, expected) => {
    if (expected instanceof RegExp) return expected.test(String(actual ?? ''));
    if (
        expected &&
        typeof expected === 'object' &&
        !(expected instanceof mongoose.Types.ObjectId)
    ) {
        if ('$gt' in expected) return actual != null && actual > expected.$gt;
        if ('$nin' in expected) {
            return !expected.$nin.some((candidate) => String(candidate) === String(actual));
        }
        if ('$regex' in expected) {
            const regex = new RegExp(expected.$regex, expected.$options ?? '');
            return regex.test(String(actual ?? ''));
        }
        if ('$not' in expected) {
            return !matchesValue(actual, expected.$not);
        }
        return false;
    }
    if (actual instanceof Date && expected instanceof Date) {
        return actual.getTime() === expected.getTime();
    }
    return String(actual) === String(expected);
};

const matchesFilter = (doc, filter = {}) =>
    Object.entries(filter).every(([key, expected]) => {
        if (key === '$or') {
            return expected.some((clause) =>
                Object.entries(clause).some(([field, value]) => matchesValue(doc[field], value))
            );
        }
        return matchesValue(doc[key], expected);
    });

const mockFind = (documents, filter) => {
    const query = {
        sortSpec: {},
        skipCount: 0,
        limitCount: Infinity,
        sort(spec) {
            this.sortSpec = spec;
            return this;
        },
        skip(value) {
            this.skipCount = value;
            return this;
        },
        limit(value) {
            this.limitCount = value;
            return this;
        },
        lean() {
            const docs = documents
                .filter((doc) => matchesFilter(doc, filter))
                .sort((left, right) => {
                    for (const [field, direction] of Object.entries(this.sortSpec)) {
                        const leftValue = left[field] instanceof Date
                            ? left[field].getTime()
                            : String(left[field]);
                        const rightValue = right[field] instanceof Date
                            ? right[field].getTime()
                            : String(right[field]);
                        if (leftValue !== rightValue) {
                            return direction < 0
                                ? (leftValue > rightValue ? -1 : 1)
                                : (leftValue < rightValue ? -1 : 1);
                        }
                    }
                    return 0;
                })
                .slice(this.skipCount, this.skipCount + this.limitCount);
            return Promise.resolve(docs);
        },
    };
    return query;
};

const originals = {
    requestFind: ClientRegistrationRequest.find,
    requestCount: ClientRegistrationRequest.countDocuments,
    requestAggregate: ClientRegistrationRequest.aggregate,
    requestDistinct: ClientRegistrationRequest.distinct,
    invitationFind: ClientProspectInvitation.find,
    invitationCount: ClientProspectInvitation.countDocuments,
};

ClientRegistrationRequest.find = (filter) => mockFind(registrationRequests, filter);
ClientRegistrationRequest.countDocuments = async (filter) =>
    registrationRequests.filter((doc) => matchesFilter(doc, filter)).length;
ClientRegistrationRequest.distinct = async (_field, filter) =>
    registrationRequests
        .filter((doc) => matchesFilter(doc, filter))
        .map((doc) => doc.invitationId);
ClientRegistrationRequest.aggregate = async (pipeline) => {
    const trainerId = pipeline[0].$match.trainerId;
    const counts = new Map();
    for (const doc of registrationRequests) {
        if (String(doc.trainerId) !== String(trainerId)) continue;
        counts.set(doc.approvalStatus, (counts.get(doc.approvalStatus) ?? 0) + 1);
    }
    return [...counts].map(([_id, count]) => ({ _id, count }));
};
ClientProspectInvitation.find = (filter) => mockFind(prospectInvitations, filter);
ClientProspectInvitation.countDocuments = async (filter) =>
    prospectInvitations.filter((doc) => matchesFilter(doc, filter)).length;

const assertIds = (records) => records.map((record) => record.id);

try {
    const all = await clientRegistrationRequestService.list(String(trainerA), {
        workflowFilter: 'all',
        page: 1,
        limit: 20,
    });
    assert.equal(
        all.pagination.total,
        6,
        'all total includes four requests and two eligible invitations'
    );
    assert.equal(all.pagination.pages, 1);
    assert.deepEqual(
        new Set(
            all.requests
                .filter((item) => item.recordType === 'registration_request')
                .map((item) => item.approvalStatus)
        ),
        new Set(['pending', 'approved', 'rejected'])
    );
    assert.ok(all.requests.some((item) => item.id === String(needleInvitation._id)));
    assert.ok(all.requests.every((item) => item.id !== String(submittedInvitation._id)));
    assert.ok(all.requests.every((item) => item.id !== String(prospectInvitations[3]._id)));
    assert.ok(all.requests.every((item) => item.id !== String(prospectInvitations[4]._id)));
    assert.ok(all.requests.every((item) => item.id !== String(prospectInvitations[5]._id)));
    assert.ok(all.requests.every((item) => item.id !== String(prospectInvitations[6]._id)));
    console.log(
        'PASS: all merges every request status with eligible awaiting-form invitations only'
    );

    const page1 = await clientRegistrationRequestService.list(String(trainerA), {
        workflowFilter: 'all', page: 1, limit: 2,
    });
    const page2 = await clientRegistrationRequestService.list(String(trainerA), {
        workflowFilter: 'all', page: 2, limit: 2,
    });
    const page3 = await clientRegistrationRequestService.list(String(trainerA), {
        workflowFilter: 'all', page: 3, limit: 2,
    });
    assert.deepEqual(
        [page1.pagination, page2.pagination, page3.pagination].map(
            ({ page, limit, total, pages }) => ({ page, limit, total, pages })
        ),
        [1, 2, 3].map((page) => ({ page, limit: 2, total: 6, pages: 3 }))
    );
    assert.equal(
        new Set([
            ...assertIds(page1.requests),
            ...assertIds(page2.requests),
            ...assertIds(page3.requests),
        ]).size,
        6
    );
    assert.deepEqual(
        [...page1.requests, ...page2.requests, ...page3.requests].map((item) => item.id),
        all.requests.map((item) => item.id)
    );
    console.log('PASS: combined pagination returns stable pages and combined total/pages');

    const awaiting = await clientRegistrationRequestService.list(String(trainerA), {
        workflowFilter: 'awaiting_form', page: 1, limit: 20,
    });
    assert.equal(awaiting.pagination.total, 2);
    assert.ok(awaiting.requests.every((item) => item.recordType === 'prospect_invitation'));
    console.log('PASS: awaiting_form remains invitation-only and uses existing eligibility rules');

    const search = await clientRegistrationRequestService.list(String(trainerA), {
        workflowFilter: 'all', search: 'Needle', page: 1, limit: 20,
    });
    assert.equal(search.pagination.total, 2);
    assert.ok(search.requests.some((item) => item.id === String(needleInvitation._id)));
    assert.ok(search.requests.some((item) => item.id === String(needleRequest._id)));
    console.log('PASS: all search matches both registration request and invitation fields');

    const otherTrainer = await clientRegistrationRequestService.list(String(trainerB), {
        workflowFilter: 'all', page: 1, limit: 20,
    });
    assert.equal(otherTrainer.pagination.total, 2);
    assert.ok(otherTrainer.requests.every((item) =>
        item.id === String(prospectInvitations[6]._id) ||
        item.id === String(registrationRequests[4]._id)
    ));
    console.log('PASS: unified list remains trainer-scoped');

    for (const [workflowFilter, approvalStatus] of [
        ['pending_approval', 'pending'],
        ['approved', 'approved'],
        ['rejected', 'rejected'],
    ]) {
        const filtered = await clientRegistrationRequestService.list(String(trainerA), {
            workflowFilter, page: 1, limit: 20,
        });
        assert.ok(filtered.requests.length > 0);
        assert.ok(filtered.requests.every((item) =>
            item.recordType === 'registration_request' && item.approvalStatus === approvalStatus
        ));
        console.log(`PASS: ${workflowFilter} remains registration-request-only`);
    }
} finally {
    ClientRegistrationRequest.find = originals.requestFind;
    ClientRegistrationRequest.countDocuments = originals.requestCount;
    ClientRegistrationRequest.aggregate = originals.requestAggregate;
    ClientRegistrationRequest.distinct = originals.requestDistinct;
    ClientProspectInvitation.find = originals.invitationFind;
    ClientProspectInvitation.countDocuments = originals.invitationCount;
}
