// Dev and prod share one Neon host, so a swapped secret would silently hit the
// wrong database. Stop unless DIRECT_URL names the database this branch expects.
const { DIRECT_URL, EXPECTED_DB } = process.env;

if (!DIRECT_URL || !EXPECTED_DB) {
  console.error('::error::Database secret is not set for this branch - see docs/ci-cd.md');
  process.exit(1);
}

let actual;
try {
  actual = decodeURIComponent(new URL(DIRECT_URL).pathname.slice(1));
} catch {
  console.error('::error::Database secret is not a valid connection URL');
  process.exit(1);
}

if (actual !== EXPECTED_DB) {
  console.error(`::error::Expected database "${EXPECTED_DB}" but the secret points at "${actual}"`);
  process.exit(1);
}
console.log(`Target database: ${actual}`);
