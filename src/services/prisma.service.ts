import { PrismaClient } from "@prisma/client";
import { PrismaNeon } from "@prisma/adapter-neon";
import { neonConfig } from "@neondatabase/serverless";
import ws from "ws";
// Side effect: money (Decimal) columns serialize to JSON as numbers.
import "@/utils/money";

neonConfig.webSocketConstructor = ws;

let _client: PrismaClient | null = null;

// The address fields frozen into Complaint.addressSnapshot when a job closes.
// Keep in step with complaint_address_snapshot() in
// prisma/migrations/20261219120000_address_archive_transfer/migration.sql.
const ADDRESS_SNAPSHOT_FIELDS = [
  'title', 'houseNo', 'societyName', 'addressLineOne', 'addressLineTwo', 'area',
  'pinCode', 'city', 'state', 'country', 'latitude', 'longitude', 'directionNote',
] as const;

// A closed complaint shows its address as it was when the job closed, not as
// the customer later edited it. The frozen values replace the live ones in the
// same `address` object, so every API response keeps its shape and no client
// changes. Applies to every complaint row in any query's result — top level or
// nested inside another model's include — that carries both `address` and
// `addressSnapshot` (only Complaint has addressSnapshot).
function showFrozenAddress(complaint: { address?: unknown; addressSnapshot?: unknown }): void {
  const { address, addressSnapshot } = complaint;
  if (!address || typeof address !== 'object') return;
  if (!addressSnapshot || typeof addressSnapshot !== 'object' || Array.isArray(addressSnapshot)) return;

  const frozen = addressSnapshot as Record<string, unknown>;
  const shown: Record<string, unknown> = { ...(address as Record<string, unknown>) };
  for (const field of ADDRESS_SNAPSHOT_FIELDS) {
    // Only fields the caller selected, so a narrow `select` stays narrow.
    if (field in shown && field in frozen) shown[field] = frozen[field];
  }
  complaint.address = shown;
}

// Walks a query result (plain objects and arrays only — Dates, Decimals and
// Buffers are skipped) and applies showFrozenAddress to every complaint row.
// Depth-capped: Prisma results are never deeper than the include tree.
function showFrozenAddresses(value: unknown, depth = 0): void {
  if (depth > 8 || !value || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const item of value) showFrozenAddresses(item, depth + 1);
    return;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return;

  const row = value as Record<string, unknown>;
  if ('addressSnapshot' in row && 'address' in row) showFrozenAddress(row);
  for (const key in row) {
    if (key === 'addressSnapshot') continue;
    showFrozenAddresses(row[key], depth + 1);
  }
}

function withFrozenAddresses(client: PrismaClient): PrismaClient {
  // $extends returns a differently-typed client with the same runtime API;
  // the cast keeps every caller typed against the plain PrismaClient.
  return client.$extends({
    query: {
      $allModels: {
        async $allOperations({ args, query }) {
          const result = await query(args);
          showFrozenAddresses(result);
          return result;
        },
      },
    },
  }) as unknown as PrismaClient;
}

function getClient(): PrismaClient {
  if (!_client) {
    // Neon's serverless WebSocket adapter requires a real Neon endpoint — it
    // can't reach a plain local Postgres database such as `nexus_test` (Jest)
    // or `nexus_e2e` (end-to-end stack; see docs/authentication.md §9). Every
    // Neon-hosted environment (local dev against Neon, staging, prod) uses the adapter.
    const isNeon = /\.neon\.tech\b/.test(process.env.DATABASE_URL ?? '');
    if (process.env.NODE_ENV === 'test' || !isNeon) {
      _client = withFrozenAddresses(new PrismaClient());
    } else {
      const adapter = new PrismaNeon({ connectionString: process.env.DATABASE_URL });
      _client = withFrozenAddresses(new PrismaClient({ adapter }));
    }
  }
  return _client;
}

// Defer instantiation until first use so process.env.DATABASE_URL is set by
// initializeConfig() before Prisma reads it.
export default new Proxy({} as PrismaClient, {
  get(_target, prop, receiver) {
    return Reflect.get(getClient(), prop, receiver);
  },
});
