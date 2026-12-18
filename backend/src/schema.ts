import { readFileSync } from 'node:fs';
import { Db, IndexDescription, MongoServerError } from 'mongodb';

type CollectionSpec = {
  required: string[];
  properties: Record<string, unknown>;
  indexes: IndexDescription[];
};
const contract: { version: number; collections: Record<string, CollectionSpec> } =
  JSON.parse(readFileSync(new URL('../../shared/collections.json', import.meta.url), 'utf8'));

export async function ensureSchema(db: Db) {
  if (contract.version !== 1) throw new Error('Unsupported database contract');
  for (const [name, { required, properties, indexes }] of Object.entries(contract.collections)) {
    const validator = { $jsonSchema: { bsonType: 'object', required, properties } };
    try {
      await db.createCollection(name, { validator });
    } catch (error) {
      if (!(error instanceof MongoServerError && error.code === 48)) throw error;
      await db.command({ collMod: name, validator });
    }
    if (indexes.length) await db.collection(name).createIndexes(indexes);
  }
  await db.collection<{ _id: string; reservedBytes: number }>('storageBudget')
    .updateOne({ _id: 'originals' }, { $setOnInsert: { reservedBytes: 0 } }, { upsert: true });
}
