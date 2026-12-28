import { MongoClient, type Db } from 'mongodb';
import { attachDatabasePool } from '@vercel/functions';
import { config } from '@/configs';
import { logger } from '@/utils/logger';

// MongoDB holds provider locations only (docs/provider-location.md); all other
// data is in Postgres. One client per process: on Vercel each instance opens
// its own pool and the free Atlas tier allows 500 connections in total, so the
// pool is small and idle connections are dropped quickly.
let dbPromise: Promise<Db> | null = null;
let client: MongoClient | null = null;

export const PROVIDER_LOCATIONS = 'provider_locations';
export const PROVIDER_ROUTES = 'provider_routes';

export const isMongoConfigured = (): boolean => Boolean(config.mongo?.uri);

const connect = async (): Promise<Db> => {
  const next = new MongoClient(config.mongo.uri, {
    maxPoolSize:              5,
    minPoolSize:              0,
    maxIdleTimeMS:            10_000,
    connectTimeoutMS:         5_000,
    serverSelectionTimeoutMS: 5_000,
  });
  try {
    await next.connect();
    const db = next.db(config.mongo.dbName);
    // No-ops when they already exist. expireAfterSeconds: 0 = delete once
    // expiresAt has passed.
    await Promise.all([
      db.collection(PROVIDER_LOCATIONS).createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
      db.collection(PROVIDER_ROUTES).createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
      db.collection(PROVIDER_ROUTES).createIndex({ providerId: 1, day: 1 }, { unique: true }),
    ]);
    // Lets Vercel close idle connections before it suspends the instance.
    attachDatabasePool(next);
    client = next;
    logger.info('[Mongo] Connected');
    return db;
  } catch (err) {
    await next.close().catch(() => undefined);
    throw err;
  }
};

export const getMongoDb = (): Promise<Db> => {
  if (!dbPromise) {
    // A failed connection is not remembered, so the next request retries.
    dbPromise = connect().catch((err) => {
      dbPromise = null;
      throw err;
    });
  }
  return dbPromise;
};

export const closeMongo = async (): Promise<void> => {
  const open = client;
  client = null;
  dbPromise = null;
  await open?.close();
};
