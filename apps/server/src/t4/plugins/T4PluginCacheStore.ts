// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import * as DateTime from "effect/DateTime";
import type { T4PluginLinkBadge, T4PluginResolvedLinkStatus } from "@t3tools/contracts";

export interface T4CachedLinkPayload {
  readonly status: T4PluginResolvedLinkStatus;
  readonly kind: string;
  readonly title: string | null;
  readonly iconKey: string | null;
  readonly subtitle: string | null;
  readonly badges: ReadonlyArray<T4PluginLinkBadge>;
  readonly modifiedAt: string | null;
  readonly errorMessage: string | null;
}

export type T4LinkCacheLookup =
  | { readonly state: "miss" }
  | { readonly state: "fresh"; readonly payload: T4CachedLinkPayload }
  | { readonly state: "stale"; readonly payload: T4CachedLinkPayload };

const FRESH_MS_BY_STATUS: Readonly<Record<T4PluginResolvedLinkStatus, number>> = {
  ok: 24 * 60 * 60 * 1000, // 24 hours
  forbidden: 30 * 60 * 1000, // 30 minutes
  not_found: 24 * 60 * 60 * 1000, // 24 hours
  unsupported: 7 * 24 * 60 * 60 * 1000, // 7 days
  error: 0, // plugin-level errors are not cached
};

const STALE_MS_BY_STATUS: Readonly<Record<T4PluginResolvedLinkStatus, number>> = {
  ok: 30 * 24 * 60 * 60 * 1000, // 30 days SWR window
  forbidden: 30 * 60 * 1000,
  not_found: 24 * 60 * 60 * 1000,
  unsupported: 7 * 24 * 60 * 60 * 1000,
  error: 0,
};

interface CacheRow {
  readonly status: string;
  readonly payload_json: string;
  readonly fresh_until: number;
  readonly stale_until: number;
}

export class T4PluginCacheStore {
  private db: NodeSqlite.DatabaseSync | null = null;
  private readonly dbPath: string;

  constructor(dbPath: string) {
    this.dbPath = dbPath;
  }

  private open(): NodeSqlite.DatabaseSync {
    if (this.db) return this.db;
    NodeFS.mkdirSync(NodePath.dirname(this.dbPath), { recursive: true });
    const db = new NodeSqlite.DatabaseSync(this.dbPath);
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec("PRAGMA busy_timeout = 1000;");
    db.exec(`
      CREATE TABLE IF NOT EXISTS link_cache (
        cache_key TEXT PRIMARY KEY,
        status TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        fetched_at INTEGER NOT NULL,
        fresh_until INTEGER NOT NULL,
        stale_until INTEGER NOT NULL,
        last_accessed_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_t4_plugin_link_cache_lru
        ON link_cache (last_accessed_at ASC);
    `);
    this.db = db;
    return db;
  }

  get(cacheKey: string, nowMs = DateTime.toEpochMillis(DateTime.nowUnsafe())): T4LinkCacheLookup {
    try {
      const db = this.open();
      const row = db
        .prepare(
          "SELECT status, payload_json, fresh_until, stale_until FROM link_cache WHERE cache_key = ?",
        )
        .get(cacheKey) as CacheRow | undefined;
      if (!row) return { state: "miss" };
      if (nowMs > row.stale_until) {
        db.prepare("DELETE FROM link_cache WHERE cache_key = ?").run(cacheKey);
        return { state: "miss" };
      }
      const payload = JSON.parse(row.payload_json) as T4CachedLinkPayload;
      db.prepare("UPDATE link_cache SET last_accessed_at = ? WHERE cache_key = ?").run(
        nowMs,
        cacheKey,
      );
      if (nowMs <= row.fresh_until) {
        return { state: "fresh", payload };
      }
      return { state: "stale", payload };
    } catch {
      return { state: "miss" };
    }
  }

  setMany(
    entries: ReadonlyArray<{ readonly cacheKey: string; readonly payload: T4CachedLinkPayload }>,
    maxEntries: number,
    nowMs = DateTime.toEpochMillis(DateTime.nowUnsafe()),
  ): void {
    const cacheable = entries.filter((entry) => FRESH_MS_BY_STATUS[entry.payload.status] > 0);
    if (cacheable.length === 0) return;
    try {
      const db = this.open();
      const stmt = db.prepare(`
        INSERT INTO link_cache (
          cache_key, status, payload_json, fetched_at, fresh_until, stale_until, last_accessed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(cache_key) DO UPDATE SET
          status = excluded.status,
          payload_json = excluded.payload_json,
          fetched_at = excluded.fetched_at,
          fresh_until = excluded.fresh_until,
          stale_until = excluded.stale_until,
          last_accessed_at = excluded.last_accessed_at
      `);
      db.exec("BEGIN");
      try {
        for (const entry of cacheable) {
          const freshUntil = nowMs + FRESH_MS_BY_STATUS[entry.payload.status];
          const staleUntil = nowMs + STALE_MS_BY_STATUS[entry.payload.status];
          stmt.run(
            entry.cacheKey,
            entry.payload.status,
            JSON.stringify(entry.payload),
            nowMs,
            freshUntil,
            staleUntil,
            nowMs,
          );
        }
        if (maxEntries > 0) {
          const countRow = db.prepare("SELECT COUNT(*) AS cnt FROM link_cache").get() as
            | { readonly cnt: number }
            | undefined;
          const overflow = (countRow?.cnt ?? 0) - maxEntries;
          if (overflow > 0) {
            db.prepare(
              `DELETE FROM link_cache WHERE cache_key IN (
                SELECT cache_key FROM link_cache ORDER BY last_accessed_at ASC LIMIT ?
              )`,
            ).run(overflow);
          }
        }
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    } catch {
      // Cache persistence is best-effort; never fail resolution if disk write fails.
    }
  }

  count(): number {
    if (!this.db && !NodeFS.existsSync(this.dbPath)) return 0;
    try {
      const db = this.open();
      const row = db.prepare("SELECT COUNT(*) AS cnt FROM link_cache").get() as
        | { readonly cnt: number }
        | undefined;
      return Number(row?.cnt ?? 0);
    } catch {
      return 0;
    }
  }

  clear(): void {
    if (!this.db && !NodeFS.existsSync(this.dbPath)) return;
    try {
      const db = this.open();
      db.exec("DELETE FROM link_cache");
    } catch {
      // Ignore clear errors on corrupted cache; next open will recreate if deleted.
    }
  }

  close(): void {
    if (!this.db) return;
    try {
      this.db.close();
    } catch {
      // Ignore close errors.
    }
    this.db = null;
  }

  deleteDatabase(): void {
    this.close();
    for (const suffix of ["", "-wal", "-shm"]) {
      const target = `${this.dbPath}${suffix}`;
      try {
        if (NodeFS.existsSync(target)) {
          NodeFS.unlinkSync(target);
        }
      } catch {
        // Ignore cleanup errors.
      }
    }
  }
}
