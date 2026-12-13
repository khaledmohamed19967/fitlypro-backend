import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import {
    runInNutritionPlanTransaction,
} from '../src/modules/nutrition-plan-assignments/nutrition-plan-guard.helpers.js';

const originals = {
    getClient: mongoose.connection.getClient,
    startSession: mongoose.startSession,
};
const client = new mongoose.mongo.MongoClient('mongodb://127.0.0.1:27017');
const sessions = [];
let commitBehavior;

mongoose.connection.getClient = () => ({ topology: { description: { type: 'ReplicaSetWithPrimary' } } });
mongoose.startSession = async () => {
    const session = client.startSession();
    const actualCommit = session.commitTransaction.bind(session);
    const actualEnd = session.endSession.bind(session);
    session.commitTransaction = async () => commitBehavior(session, actualCommit);
    session.abortTransaction = async () => {
        if (session.inTransaction()) session.transaction.transition('TRANSACTION_ABORTED');
        return {};
    };
    session.endSession = async (...args) => {
        session.endCount = (session.endCount ?? 0) + 1;
        return actualEnd(...args);
    };
    sessions.push(session);
    return session;
};

const unknownCommit = () => {
    const error = new mongoose.mongo.MongoError('synthetic unknown commit result');
    error.addErrorLabel('UnknownTransactionCommitResult');
    return error;
};

try {
    let callbackCount = 0;
    let commitCount = 0;
    commitBehavior = async (session) => {
        commitCount += 1;
        if (commitCount === 1) throw unknownCommit();
        session.transaction.transition('TRANSACTION_COMMITTED');
        return {};
    };
    const result = await runInNutritionPlanTransaction(async () => {
        callbackCount += 1;
        return 'committed';
    });
    assert.equal(result, 'committed');
    assert.equal(callbackCount, 1, 'unknown commit must not rerun the business callback');
    assert.equal(commitCount, 2, 'driver retries commit on the same session');
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0].endCount, 1);
    console.log('PASS: MongoDB driver retries unknown commit on the same session without callback replay');

    sessions.length = 0;
    callbackCount = 0;
    commitCount = 0;
    commitBehavior = async () => {
        commitCount += 1;
        await new Promise((resolve) => setTimeout(resolve, 4));
        throw unknownCommit();
    };
    await assert.rejects(
        runInNutritionPlanTransaction(async () => { callbackCount += 1; }, { transactionTimeoutMS: 1 }),
        (error) => error.statusCode === 503 && error.errors?.[0]?.code === 'TRANSACTION_OUTCOME_UNKNOWN'
    );
    assert.equal(callbackCount, 1);
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0].endCount, 1);
    console.log('PASS: exhausted unknown-commit retries return explicit outcome-unknown and clean up session');

    sessions.length = 0;
    callbackCount = 0;
    commitBehavior = async (session) => {
        session.transaction.transition('TRANSACTION_COMMITTED');
        return {};
    };
    let transactionCallbackAttempts = 0;
    const transient = new mongoose.mongo.MongoError('synthetic transient transaction error');
    transient.addErrorLabel('TransientTransactionError');
    const transientResult = await runInNutritionPlanTransaction(async () => {
        callbackCount += 1;
        transactionCallbackAttempts += 1;
        if (transactionCallbackAttempts === 1) throw transient;
        return 'retried';
    });
    assert.equal(transientResult, 'retried');
    assert.equal(callbackCount, 2, 'driver retries the callback for a labeled transient transaction error');
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0].endCount, 1);
    console.log('PASS: TransientTransactionError retries the callback and ends the session');

    sessions.length = 0;
    let nonRetryableCount = 0;
    commitBehavior = async (session) => {
        session.transaction.transition('TRANSACTION_COMMITTED');
        return {};
    };
    const nonRetryable = new Error('not retryable');
    nonRetryable.code = 112;
    await assert.rejects(runInNutritionPlanTransaction(async () => {
        nonRetryableCount += 1;
        throw nonRetryable;
    }));
    assert.equal(nonRetryableCount, 1, 'raw write-conflict code without TTE label is not replayed');
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0].endCount, 1);
    console.log('PASS: non-retryable error is not retried and the session is ended');
} finally {
    mongoose.connection.getClient = originals.getClient;
    mongoose.startSession = originals.startSession;
    await client.close();
}
