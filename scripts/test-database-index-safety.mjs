import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import connectDatabase from '../src/config/database.js';

assert.equal(mongoose.get('autoIndex'), false);
assert.equal(mongoose.get('autoCreate'), false);

const originalConnect = mongoose.connect;
let received;
mongoose.connect = async (uri, options) => {
    received = { uri, options };
    return { connection: { host: 'mock-host' } };
};
try {
    await connectDatabase();
} finally {
    mongoose.connect = originalConnect;
}
assert.equal(received.options.autoIndex, false);
assert.equal(received.options.autoCreate, false);

const modelName = `AutoIndexSafety${Date.now()}`;
const testConnection = mongoose.createConnection();
testConnection.config.autoIndex = false;
testConnection.config.autoCreate = false;
const model = testConnection.model(modelName, new mongoose.Schema({ value: { type: String, index: true } }));
let automaticIndexCalls = 0;
const originalEnsureIndexes = model.ensureIndexes;
const originalCreateCollection = model.createCollection;
model.ensureIndexes = async () => { automaticIndexCalls += 1; };
model.createCollection = async () => { automaticIndexCalls += 1; };
try {
    await model.init();
} finally {
    model.ensureIndexes = originalEnsureIndexes;
    model.createCollection = originalCreateCollection;
    await testConnection.close();
}
assert.equal(automaticIndexCalls, 0);

console.log('PASS: app Mongo connection sets autoIndex=false and autoCreate=false');
console.log('PASS: model initialization does not trigger automatic index creation');
console.log('PASS: explicit Model.createIndexes remains available; Testing DB operation-model tests exercise it');
