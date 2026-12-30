import { MongoMemoryServer } from 'mongodb-memory-server';

let mongod = null;

export async function startTestMongo() {
  if (process.env.MONGODB_URI && process.env.MONGODB_TEST_READY === '1') return process.env.MONGODB_URI;
  mongod = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongod.getUri();
  process.env.MONGODB_DB = process.env.MONGODB_DB || `rescraper_test_${Date.now()}`;
  process.env.MONGODB_TEST_READY = '1';
  return process.env.MONGODB_URI;
}

export async function stopTestMongo() {
  if (mongod) await mongod.stop();
  mongod = null;
}
