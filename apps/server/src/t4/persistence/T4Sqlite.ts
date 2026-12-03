import { ProjectTodoUnavailableError } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import * as ServerConfig from "../../config.ts";

const T4_SQLITE_BUSY_TIMEOUT_MS = 1000;
const T4_WAL_SIZE_LIMIT_BYTES = 32 * 1024 * 1024;

class T4SqliteMigrationMismatchError extends Schema.TaggedError<T4SqliteMigrationMismatchError>()(
  "T4SqliteMigrationMismatchError",
  {
    id: Schema.Number,
    expected: Schema.String,
    found: Schema.String,
  },
) {
  override get message(): string {
    return `T4 SQLite migration ${this.id} mismatch: expected '${this.expected}', found '${this.found}'.`;
  }
}

interface T4Migration {
  readonly id: number;
  readonly name: string;
  readonly up: (sql: SqlClient.SqlClient) => Effect.Effect<void, SqlError.SqlError>;
}

const migrateProjectTodos = Effect.fn("T4Sqlite.migration.001_ProjectTodos")(function* (
  sql: SqlClient.SqlClient,
) {
  yield* sql`
    CREATE TABLE IF NOT EXISTS t4_project_todos (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('todo', 'note')),
      title TEXT NOT NULL,
      body TEXT NOT NULL DEFAULT '',
      priority TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('normal', 'high')),
      pinned INTEGER NOT NULL DEFAULT 0,
      source_thread_id TEXT,
      linked_thread_id TEXT,
      file_refs_json TEXT NOT NULL DEFAULT '[]',
      created_by TEXT NOT NULL DEFAULT 'user' CHECK (created_by IN ('user', 'agent')),
      revision INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      completed_at TEXT,
      archived_at TEXT
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_t4_todos_project_order
    ON t4_project_todos (project_id, created_at DESC, id DESC)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_t4_todos_project_active
    ON t4_project_todos (project_id, archived_at, pinned DESC, completed_at, updated_at DESC)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_t4_todos_created_at
    ON t4_project_todos (created_at DESC, id DESC)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_t4_todos_completed_at
    ON t4_project_todos (completed_at DESC, id DESC)
    WHERE completed_at IS NOT NULL
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_t4_todos_linked_thread
    ON t4_project_todos (linked_thread_id)
    WHERE linked_thread_id IS NOT NULL
  `;
});

const migrateSyncedComposerDrafts = Effect.fn("T4Sqlite.migration.002_SyncedComposerDrafts")(
  function* (sql: SqlClient.SqlClient) {
    yield* sql`
      CREATE TABLE IF NOT EXISTS t4_synced_composer_drafts (
        thread_id TEXT PRIMARY KEY,
        text TEXT NOT NULL DEFAULT '',
        attachments_json TEXT NOT NULL DEFAULT '[]',
        revision INTEGER NOT NULL DEFAULT 1,
        source_client_id TEXT,
        updated_at TEXT NOT NULL
      )
    `;
    yield* sql`
      CREATE INDEX IF NOT EXISTS idx_t4_synced_drafts_updated_at
      ON t4_synced_composer_drafts (updated_at DESC)
    `;
  },
);

const migrateThreadTasks = Effect.fn("T4Sqlite.migration.003_ThreadTasks")(function* (
  sql: SqlClient.SqlClient,
) {
  yield* sql`CREATE TABLE IF NOT EXISTS t4_thread_tasks (
    id TEXT PRIMARY KEY, subscriber_thread_id TEXT NOT NULL, subscriber_project_id TEXT NOT NULL,
    target_thread_id TEXT NOT NULL, target_project_id TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('dispatching','working','blocked','completed','failed','redirected','cancelled','expired')),
    terminal_reason TEXT, current_round INTEGER NOT NULL DEFAULT 1, chain_depth INTEGER NOT NULL DEFAULT 1,
    max_chain_depth INTEGER NOT NULL DEFAULT 5, resume_hint TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, expires_at TEXT NOT NULL
)`;
  yield* sql`CREATE INDEX IF NOT EXISTS idx_t4_thread_tasks_active_target ON t4_thread_tasks(target_thread_id,state) WHERE state IN ('dispatching','working','blocked')`;
  yield* sql`CREATE INDEX IF NOT EXISTS idx_t4_thread_tasks_active_subscriber ON t4_thread_tasks(subscriber_thread_id,state) WHERE state IN ('dispatching','working','blocked')`;
  yield* sql`CREATE TABLE IF NOT EXISTS t4_thread_task_rounds (
    task_id TEXT NOT NULL REFERENCES t4_thread_tasks(id) ON DELETE CASCADE, round INTEGER NOT NULL,
    subscriber_thread_id TEXT NOT NULL, target_thread_id TEXT NOT NULL, request_key TEXT, request_fingerprint TEXT NOT NULL,
    target_command_id TEXT NOT NULL UNIQUE, target_message_id TEXT NOT NULL UNIQUE, target_run_id TEXT,
    chain_depth INTEGER NOT NULL DEFAULT 1, dispatch_status TEXT, delivery TEXT,
    expects_output INTEGER NOT NULL DEFAULT 0, notify_on_blocked INTEGER NOT NULL DEFAULT 1,
    state TEXT NOT NULL CHECK (state IN ('dispatching','dispatch_refused','working','blocked','completed','failed','redirected','cancelled','expired')),
    terminal_reason TEXT, refusal_code TEXT, refusal_message TEXT, notified_block_keys_json TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY(task_id,round)
)`;
  yield* sql`CREATE UNIQUE INDEX IF NOT EXISTS idx_t4_thread_task_rounds_request_dedupe ON t4_thread_task_rounds(subscriber_thread_id,request_key) WHERE request_key IS NOT NULL`;
  yield* sql`CREATE TABLE IF NOT EXISTS t4_thread_task_wakes (
    id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES t4_thread_tasks(id) ON DELETE CASCADE, subscriber_thread_id TEXT NOT NULL,
    round INTEGER NOT NULL, wake_seq INTEGER NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('blocked','terminal')),
    command_id TEXT NOT NULL UNIQUE, message_id TEXT NOT NULL UNIQUE, payload_text TEXT NOT NULL, notification_json TEXT NOT NULL,
    attempt_count INTEGER NOT NULL DEFAULT 0, delivery_status TEXT NOT NULL CHECK(delivery_status IN ('pending','committed','voided','rejected')),
    error_reason TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(task_id,round,wake_seq)
)`;
  yield* sql`CREATE INDEX IF NOT EXISTS idx_t4_thread_task_wakes_pending ON t4_thread_task_wakes(delivery_status,created_at) WHERE delivery_status='pending'`;
  yield* sql`CREATE TABLE IF NOT EXISTS t4_thread_causal_budget (
    message_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, task_id TEXT NOT NULL REFERENCES t4_thread_tasks(id) ON DELETE CASCADE,
    direction TEXT NOT NULL CHECK(direction IN ('outbound_task','inbound_wake')), chain_depth INTEGER NOT NULL, created_at TEXT NOT NULL
)`;
  yield* sql`CREATE INDEX IF NOT EXISTS idx_t4_thread_causal_budget_thread_created ON t4_thread_causal_budget(thread_id,created_at)`;
});

const migrateExternalWatches = Effect.fn("T4Sqlite.migration.004_ExternalWatches")(function* (
  sql: SqlClient.SqlClient,
) {
  yield* sql`CREATE TABLE IF NOT EXISTS t4_external_watches (
    id TEXT PRIMARY KEY,
    subscriber_thread_id TEXT NOT NULL,
    subscriber_project_id TEXT NOT NULL,
    watch_kind TEXT NOT NULL,
    request_key TEXT,
    request_fingerprint TEXT NOT NULL,
    target_key TEXT NOT NULL,
    spec_json TEXT NOT NULL,
    cursor_json TEXT NOT NULL DEFAULT '{}',
    state TEXT NOT NULL CHECK (state IN ('active','completed','failed','cancelled','expired','unreadable')),
    terminal_reason TEXT,
    resume_hint TEXT,
    next_poll_at TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    expires_at TEXT NOT NULL
  )`;
  yield* sql`CREATE UNIQUE INDEX IF NOT EXISTS idx_t4_external_watches_request_dedupe
    ON t4_external_watches (subscriber_thread_id, request_key)
    WHERE request_key IS NOT NULL`;
  yield* sql`CREATE UNIQUE INDEX IF NOT EXISTS idx_t4_external_watches_active_target
    ON t4_external_watches (subscriber_thread_id, watch_kind, target_key)
    WHERE state = 'active'`;
  yield* sql`CREATE INDEX IF NOT EXISTS idx_t4_external_watches_due
    ON t4_external_watches (next_poll_at)
    WHERE state = 'active'`;
  yield* sql`CREATE INDEX IF NOT EXISTS idx_t4_external_watches_active_subscriber
    ON t4_external_watches (subscriber_thread_id, state)
    WHERE state = 'active'`;
  yield* sql`CREATE TABLE IF NOT EXISTS t4_external_watch_wakes (
    id TEXT PRIMARY KEY,
    watch_id TEXT NOT NULL REFERENCES t4_external_watches(id) ON DELETE CASCADE,
    subscriber_thread_id TEXT NOT NULL,
    wake_seq INTEGER NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('waiting','terminal')),
    command_id TEXT NOT NULL UNIQUE,
    message_id TEXT NOT NULL UNIQUE,
    payload_text TEXT NOT NULL,
    notification_json TEXT NOT NULL,
    attempt_count INTEGER NOT NULL DEFAULT 0,
    delivery_status TEXT NOT NULL CHECK (delivery_status IN ('pending','committed','voided','rejected')),
    error_reason TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (watch_id, wake_seq)
  )`;
  yield* sql`CREATE INDEX IF NOT EXISTS idx_t4_external_watch_wakes_pending
    ON t4_external_watch_wakes (delivery_status, created_at)
    WHERE delivery_status = 'pending'`;
});

const migrateProjectTodoDueDate = Effect.fn("T4Sqlite.migration.005_ProjectTodoDueDate")(function* (
  sql: SqlClient.SqlClient,
) {
  const columns = yield* sql<{ readonly name: string }>`PRAGMA table_info(t4_project_todos)`;
  if (!columns.some((col) => col.name === "due_date")) {
    yield* sql`ALTER TABLE t4_project_todos ADD COLUMN due_date TEXT`;
  }
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_t4_todos_due_date
    ON t4_project_todos (due_date ASC, id ASC)
    WHERE due_date IS NOT NULL AND archived_at IS NULL
  `;
});

const T4_MIGRATIONS: ReadonlyArray<T4Migration> = [
  {
    id: 1,
    name: "001_ProjectTodos",
    up: migrateProjectTodos,
  },
  {
    id: 2,
    name: "002_SyncedComposerDrafts",
    up: migrateSyncedComposerDrafts,
  },
  { id: 3, name: "003_ThreadTasks", up: migrateThreadTasks },
  { id: 4, name: "004_ExternalWatches", up: migrateExternalWatches },
  { id: 5, name: "005_ProjectTodoDueDate", up: migrateProjectTodoDueDate },
];

export class T4Sqlite extends Context.Service<
  T4Sqlite,
  {
    readonly getClient: Effect.Effect<SqlClient.SqlClient, ProjectTodoUnavailableError>;
  }
>()("t3/t4/persistence/T4Sqlite") {}

const configureAndMigrate = Effect.fn("T4Sqlite.configureAndMigrate")(function* (
  sql: SqlClient.SqlClient,
  isMemory: boolean,
) {
  yield* sql.unsafe(`PRAGMA busy_timeout = ${T4_SQLITE_BUSY_TIMEOUT_MS};`);
  yield* sql`PRAGMA foreign_keys = ON;`;
  if (!isMemory) {
    yield* sql`PRAGMA journal_mode = WAL;`;
    yield* sql`PRAGMA synchronous = NORMAL;`;
    yield* sql`PRAGMA temp_store = MEMORY;`;
    yield* sql.unsafe(`PRAGMA journal_size_limit = ${T4_WAL_SIZE_LIMIT_BYTES};`);
  }

  yield* sql`
    CREATE TABLE IF NOT EXISTS t4_schema_migrations (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL
    )
  `;

  const applied = yield* sql<{ readonly id: number; readonly name: string }>`
    SELECT id, name FROM t4_schema_migrations ORDER BY id ASC
  `;
  const appliedById = new Map(applied.map((row) => [Number(row.id), row.name]));

  for (const migration of T4_MIGRATIONS) {
    const existingName = appliedById.get(migration.id);
    if (existingName !== undefined) {
      if (existingName !== migration.name) {
        return yield* new T4SqliteMigrationMismatchError({
          id: migration.id,
          expected: migration.name,
          found: existingName,
        });
      }
      continue;
    }
    const appliedAt = DateTime.formatIso(yield* DateTime.now);
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* migration.up(sql);
        yield* sql`
          INSERT INTO t4_schema_migrations (id, name, applied_at)
          VALUES (${migration.id}, ${migration.name}, ${appliedAt})
        `;
      }),
    );
  }
});

const openT4SqliteLayer = (options: { readonly filename: string; readonly isMemory: boolean }) =>
  Layer.effect(
    T4Sqlite,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* configureAndMigrate(sql, options.isMemory);
      return T4Sqlite.of({ getClient: Effect.succeed(sql) });
    }),
  ).pipe(
    // Private SqlClient stays inside T4Sqlite so upstream statev2.sqlite's SqlClient tag is untouched.
    Layer.provide(
      NodeSqliteClient.layer({
        filename: options.filename,
        ...(options.isMemory
          ? {}
          : {
              writerWorker: true,
              readerWorker: false,
              spanAttributes: {
                "db.name": "t4.sqlite",
                "service.name": "t3code-server",
              },
            }),
      }),
    ),
  );

export const layerMemory: Layer.Layer<T4Sqlite> = openT4SqliteLayer({
  filename: ":memory:",
  isMemory: true,
}).pipe(Layer.orDie);

export const layerFromPath = (
  dbPath: string,
): Layer.Layer<T4Sqlite, never, FileSystem.FileSystem | Path.Path> =>
  Layer.unwrap(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = path.dirname(dbPath);
      const dirReady = yield* fs.makeDirectory(dir, { recursive: true }).pipe(
        Effect.as(true),
        Effect.catch((cause) =>
          Effect.logWarning("Failed to create T4 SQLite directory.", { dbPath, cause }).pipe(
            Effect.as(false),
          ),
        ),
      );
      if (!dirReady) {
        return Layer.succeed(
          T4Sqlite,
          T4Sqlite.of({
            getClient: Effect.fail(
              new ProjectTodoUnavailableError({
                detail: `Project todos database directory could not be initialized at ${dir}.`,
              }),
            ),
          }),
        );
      }

      return openT4SqliteLayer({ filename: dbPath, isMemory: false }).pipe(
        Layer.catch((cause) =>
          Layer.effect(
            T4Sqlite,
            Effect.logWarning("Project todos database failed to open; todos are unavailable.", {
              dbPath,
              cause,
            }).pipe(
              Effect.as(
                T4Sqlite.of({
                  getClient: Effect.fail(
                    new ProjectTodoUnavailableError({
                      detail: `Project todos database at ${dbPath} is unavailable. Check disk permissions or remove a damaged file and restart.`,
                    }),
                  ),
                }),
              ),
            ),
          ),
        ),
      );
    }),
  );

export const layerConfig: Layer.Layer<
  T4Sqlite,
  never,
  ServerConfig.ServerConfig | FileSystem.FileSystem | Path.Path
> = Layer.unwrap(
  Effect.gen(function* () {
    const { stateDir } = yield* ServerConfig.ServerConfig;
    const path = yield* Path.Path;
    return layerFromPath(path.join(stateDir, "t4", "t4.sqlite"));
  }),
);
