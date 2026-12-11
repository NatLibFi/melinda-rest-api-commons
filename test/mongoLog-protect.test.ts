import assert from 'node:assert';
import {test, before, after} from 'node:test';
import mongoFixturesFactory from '@natlibfi/fixura-mongo';
import {Error as ApiError} from '@natlibfi/melinda-commons';
import createMongoLogOperator from '../src/mongoLog.ts';
import type {MongoLogOperator} from '../src/mongoLog.ts';
import {payloadText} from './testUtils.ts';

let mongoFixtures: any;
let mongoLogOperator: MongoLogOperator;

async function initMongofixtures() {
  mongoFixtures = await mongoFixturesFactory({
    rootPath: [import.meta.dirname, '..', 'test-fixtures', 'mongoLog'],
    gridFS: {bucketName: 'blobs'},
    useObjectId: true,
    format: {
      logs: {
        creationTime: v => new Date(String(v)),
        modificationTime: v => new Date(String(v))
      }
    }
  });
  const mongoUri = await mongoFixtures.getUri();
  mongoLogOperator = await createMongoLogOperator(mongoUri, '');
}

async function cleanup() {
  await mongoFixtures.clear();
  await mongoLogOperator.close();
  await mongoFixtures.close();
}

before(async () => {
  await initMongofixtures();
});

after(async () => {
  await cleanup();
});

test('protect is idempotent: protecting an already protected log keeps it protected', async () => {
  const logItem = {
    logItemType: 'MERGE_LOG',
    cataloger: 'IMP_TEST1',
    correlationId: '22222222-2222-4222-8222-222222222222',
    blobSequence: 1
  };
  await mongoLogOperator.addLogItem(logItem);

  await mongoLogOperator.protect(logItem.correlationId, logItem.blobSequence);

  // a second call must not toggle the log back to unprotected
  await mongoLogOperator.protect(logItem.correlationId, logItem.blobSequence);

  const {logs} = await mongoFixtures.dump();
  const own = logs.filter((doc: any) => doc.correlationId === logItem.correlationId);
  assert.equal(own.length, 1);
  assert.equal(own[0].protected, true);
});

test('unprotect sets protected to false after protect', async () => {
  const logItem = {
    logItemType: 'MERGE_LOG',
    cataloger: 'IMP_TEST1',
    correlationId: '33333333-3333-4333-8333-333333333333',
    blobSequence: 2
  };
  await mongoLogOperator.addLogItem(logItem);

  await mongoLogOperator.protect(logItem.correlationId, logItem.blobSequence);
  const result = await mongoLogOperator.unprotect(logItem.correlationId, logItem.blobSequence);
  assert.equal(result.modifiedCount, 1);

  const {logs} = await mongoFixtures.dump();
  const own = logs.filter((doc: any) => doc.correlationId === logItem.correlationId);
  assert.equal(own.length, 1);
  assert.equal(own[0].protected, false);
});

test('unprotect without blobSequence unprotects all logs of the correlationId', async () => {
  const correlationId = '44444444-4444-4444-8444-444444444444';
  await mongoLogOperator.addLogItem({logItemType: 'MERGE_LOG', cataloger: 'IMP_TEST1', correlationId, blobSequence: 1});
  await mongoLogOperator.addLogItem({logItemType: 'MATCH_LOG', cataloger: 'IMP_TEST1', correlationId, blobSequence: 2});

  await mongoLogOperator.protect(correlationId);
  const result = await mongoLogOperator.unprotect(correlationId);
  assert.equal(result.modifiedCount, 2);

  const {logs} = await mongoFixtures.dump();
  const own = logs.filter((doc: any) => doc.correlationId === correlationId);
  assert.equal(own.length, 2);
  assert.ok(own.every((doc: any) => doc.protected === false));
});

test('getExpandedListOfLogs throws ApiError when logItemTypes is provided but is not an array', async () => {
  await assert.rejects(
    () => mongoLogOperator.getExpandedListOfLogs({logItemTypes: 'MERGE_LOG'}),
    (error) => {
      assert.ok(error instanceof ApiError);
      assert.strictEqual(error.status, 400);
      assert.ok(payloadText(error).includes('logItemTypes must be an array'));
      return true;
    }
  );
});

test('getExpandedListOfLogs throws ApiError when logItemTypes contains an unknown element', async () => {
  await assert.rejects(
    () => mongoLogOperator.getExpandedListOfLogs({logItemTypes: ['MERGE_LOG', 'BOGUS_LOG']}),
    (error) => {
      assert.ok(error instanceof ApiError);
      assert.strictEqual(error.status, 400);
      assert.ok(payloadText(error).includes('Unknown logItemType'));
      return true;
    }
  );
});

test('getExpandedListOfLogs accepts UTC YYYY-MM-DD strings for dateBefore and dateAfter', async () => {
  const logItem = {
    logItemType: 'MERGE_LOG',
    cataloger: 'IMP_TEST1',
    correlationId: '66666666-6666-4666-8666-666666666666',
    blobSequence: 1
  };
  await mongoLogOperator.addLogItem(logItem);
  // both bounds as UTC 'YYYY-MM-DD' strings: the freshly created log
  // (created now) is inside the [today UTC midnight, tomorrow UTC midnight)
  // window
  const utcDay = (offsetDays: number): string => new Date(Date.now() + offsetDays * 86400000).toISOString().slice(0, 10);
  const result = await mongoLogOperator.getExpandedListOfLogs({
    logItemTypes: ['MERGE_LOG'],
    catalogers: ['IMP_TEST1'],
    dateBefore: utcDay(1),
    dateAfter: utcDay(0)
  });
  const own = result.filter(entry => entry.correlationId === logItem.correlationId);
  assert.equal(own.length, 1);
  assert.equal(own[0]?.logCount, 1);
});

test('getListOfLogs throws ApiError 500 for an unknown logItemType', async () => {
  await assert.rejects(
    () => mongoLogOperator.getListOfLogs('BOGUS_LOG'),
    (error) => {
      assert.ok(error instanceof ApiError);
      assert.strictEqual(error.status, 500);
      assert.ok(payloadText(error).includes('Unknown logItemType'));
      return true;
    }
  );
});

test('addLogItem with an unknown logItemType does not throw (warn path)', async () => {
  const logItem = {
    logItemType: 'BOGUS_LOG',
    cataloger: 'IMP_TEST1',
    correlationId: '77777777-7777-4777-8777-777777777777',
    blobSequence: 1
  };
  // checkLogItemType is called with errorUnknown=false for addLogItem, so an
  // unknown type must only warn, not throw, and the log must be stored
  await mongoLogOperator.addLogItem(logItem);

  const {logs} = await mongoFixtures.dump();
  const own = logs.filter((doc: any) => doc.correlationId === logItem.correlationId);
  assert.equal(own.length, 1);
  assert.equal(own[0].logItemType, 'BOGUS_LOG');
});

test('getExpandedListOfLogs with a valid logItemTypes array still works', async () => {
  const logItem = {
    logItemType: 'MERGE_LOG',
    cataloger: 'IMP_TEST1',
    correlationId: '55555555-5555-4555-8555-555555555555',
    blobSequence: 1
  };
  await mongoLogOperator.addLogItem(logItem);
  const result = await mongoLogOperator.getExpandedListOfLogs({logItemTypes: ['MERGE_LOG'], catalogers: ['IMP_TEST1'], dateBefore: new Date(Date.now() + 86400000).toISOString().slice(0, 10)});
  const own = result.filter(entry => entry.correlationId === logItem.correlationId);
  assert.equal(own.length, 1);
  assert.equal(own[0]?.logItemType, 'MERGE_LOG');
  assert.equal(own[0]?.cataloger, 'IMP_TEST1');
  assert.equal(own[0]?.logCount, 1);
});
