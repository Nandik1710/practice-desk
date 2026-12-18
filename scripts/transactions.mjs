// Runs inside the isolated CI web container over stdin.
import assert from 'node:assert/strict';
import { MongoClient } from 'mongodb';
import { randomUUID } from 'node:crypto';

const client = new MongoClient(process.env.MONGODB_URI);
try {
  const collection = client.db().collection('transaction_tests');
  const id = randomUUID();
  await client.withSession(async session => {
    await session.withTransaction(async () => {
      await collection.insertOne({ _id: id, value: 1 }, { session });
    });
    assert.equal((await collection.findOne({ _id: id })).value, 1);
    session.startTransaction();
    await collection.updateOne({ _id: id }, { $set: { value: 2 } }, { session });
    assert.equal((await collection.findOne({ _id: id }, { session })).value, 2);
    await session.abortTransaction();
    assert.equal((await collection.findOne({ _id: id })).value, 1);
  });
  console.log('MongoDB transaction commit and rollback verified.');
} finally {
  await client.close();
}
