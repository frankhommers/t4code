import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import WorkflowRunSubject from "./Migrations/119_WorkflowRunSubject.ts";
import AgentFeedbackErrorCode from "./Migrations/121_AgentFeedbackErrorCode.ts";
import WorkflowRunReferenceLookup from "./Migrations/125_WorkflowRunReferenceLookup.ts";

type MigrationRow = { readonly id: number; readonly name: string };

/** The id T4 gave its Tailscale table, which T3 Code uses for `WorkflowRunSubject`. */
const T4_TAILNET_MIGRATION: MigrationRow = { id: 119, name: "AuthTailnetDeviceBlocks" };

/** T3 Code migrations that T4 builds with the colliding id skipped. */
const SKIPPED_T3_MIGRATIONS = [
  [119, "WorkflowRunSubject", WorkflowRunSubject],
  [121, "AgentFeedbackErrorCode", AgentFeedbackErrorCode],
  [125, "WorkflowRunReferenceLookup", WorkflowRunReferenceLookup],
] as const;

/** Whether a T4 build with the colliding id wrote this history. */
function hasT4TailnetMigrationId(history: ReadonlyArray<MigrationRow>): boolean {
  return history.some(
    (row) => row.id === T4_TAILNET_MIGRATION.id && row.name === T4_TAILNET_MIGRATION.name,
  );
}

/**
 * T4 builds recorded their Tailscale table as migration 119, the id T3 Code gave
 * `WorkflowRunSubject`, and skipped T3's 121 and 125. The migrator runs only ids above the
 * highest recorded, so those never run on such a database. This applies them and records them
 * under T3 Code's names, so T3 Code and T4 can open the database in turn.
 */
export const reconcileT4MigrationIds = Effect.fn("reconcileT4MigrationIds")(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const tables = yield* sql`
        SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'effect_sql_migrations'
      `;
      if (tables.length === 0) return [];
      const rows = yield* sql<{ readonly migration_id: number; readonly name: string }>`
        SELECT migration_id, name FROM effect_sql_migrations
      `;
      const history = rows.map((row) => ({ id: row.migration_id, name: row.name }));
      if (!hasT4TailnetMigrationId(history)) return [];
      const latest = Math.max(...history.map((row) => row.id));
      yield* sql`
        DELETE FROM effect_sql_migrations
        WHERE migration_id = ${T4_TAILNET_MIGRATION.id} AND name = ${T4_TAILNET_MIGRATION.name}
      `;
      const executed: Array<readonly [number, string]> = [];
      for (const [id, name, migration] of SKIPPED_T3_MIGRATIONS) {
        // Ids above the highest recorded are left to the migrator.
        if (id > latest || history.some((row) => row.id === id && row.name === name)) continue;
        yield* migration;
        yield* sql`INSERT INTO effect_sql_migrations (migration_id, name) VALUES (${id}, ${name})`;
        executed.push([id, name]);
      }
      return executed;
    }),
  );
});
