import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * T4 ported Tailscale sign-in before T3 Code merged it, so this table has no T3 migration id.
 * Every id T4 picks in the shared database collides with a later T3 migration, so the table is
 * created after the numbered migrations instead, and only when it is missing.
 */
export const hasTailnetDeviceBlocksTable = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'auth_tailnet_device_blocks'
  `;
  return rows.length > 0;
});

export const ensureTailnetDeviceBlocksTable = Effect.gen(function* () {
  if (yield* hasTailnetDeviceBlocksTable) return false;
  const sql = yield* SqlClient.SqlClient;
  // Devices this host refuses for Tailscale sign-in, by StableID. A device
  // that rejoins the tailnet gets a new StableID and is not blocked.
  yield* sql`
    CREATE TABLE IF NOT EXISTS auth_tailnet_device_blocks (
      stable_node_id TEXT PRIMARY KEY,
      label TEXT,
      blocked_at TEXT NOT NULL
    )
  `;
  return true;
});
