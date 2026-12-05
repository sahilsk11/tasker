import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import SqliteDatabase from "better-sqlite3";
import * as sqliteVec from "sqlite-vec";
import { migrate } from "./migrate.js";
import { MEMORY_SEARCH_SEED, MEMORY_SEARCH_UPGRADE_STEPS } from "./standalone-memory-search-scenario.js";

const migrationsDirectory = new URL("../../migrations", import.meta.url).pathname;

void test("SQLite search upgrade backfills standalone history and preserves linked FTS, vectors, and leases", async () => {
  const directory = await mkdtemp(join(tmpdir(), "tasker-standalone-memory-search-"));
  const previousDirectory = join(directory, "previous");
  const databasePath = join(directory, "tasker.sqlite");
  try {
    await mkdir(previousDirectory);
    for (const filename of await readdir(migrationsDirectory)) {
      if (filename.endsWith(".up.sql") && filename < "000022_standalone_memory_search.up.sql") {
        await copyFile(join(migrationsDirectory, filename), join(previousDirectory, filename));
      }
    }
    migrate({ databasePath, migrationsDirectory: previousDirectory });
    const seed = new SqliteDatabase(databasePath);
    const embedding = new Float32Array(384);
    embedding[0] = 1;
    try {
      sqliteVec.load(seed);
      seed.pragma("foreign_keys = ON");
      for (const statement of MEMORY_SEARCH_SEED) {
        seed.prepare(statement).run();
      }
      seed.prepare("INSERT INTO task_memory_search_vectors (rowid, embedding) VALUES (700, ?)")
        .run(Buffer.from(embedding.buffer));
    } finally {
      seed.close();
    }
    migrate({ databasePath, migrationsDirectory });
    migrate({ databasePath, migrationsDirectory });
    const database = new SqliteDatabase(databasePath);
    try {
      sqliteVec.load(database);
      database.pragma("foreign_keys = ON");
      assert.deepEqual(database.prepare(`SELECT rowid FROM task_memory_search_vectors
        WHERE embedding MATCH ? AND k = 1`).all(Buffer.from(embedding.buffer)), [{ rowid: 700 }]);
      for (const step of MEMORY_SEARCH_UPGRADE_STEPS) {
        for (const statement of step.exec ?? []) {
          database.prepare(statement).run();
        }
        assert.deepEqual(database.prepare(step.query).all(), step.expect, step.name);
      }
      const down = await readFile(join(migrationsDirectory, "000022_standalone_memory_search.down.sql"), "utf8");
      const rollback = database.transaction(() => database.exec(down));
      assert.throws(rollback, /cannot_downgrade_with_standalone_search/u);
      assert.deepEqual(database.prepare("SELECT count(*) AS n FROM session_messages").get(), { n: 1 });
      // Remove only rebuildable standalone index state, never saved history.
      database.exec("DELETE FROM task_memory_search_jobs WHERE task_id IS NULL");
      rollback();
      assert.deepEqual(database.prepare(`SELECT rowid FROM task_memory_search_fts
        WHERE task_memory_search_fts MATCH '"retainedtitlemarker"'`).all(), [{ rowid: 700 }]);
      assert.deepEqual(database.prepare("SELECT rowid FROM task_memory_search_vectors").all(), [{ rowid: 700 }]);
      assert.throws(() => database.exec(`INSERT INTO task_memory_search_jobs
        (job_key, entity_type, entity_id, task_id, queued_at, available_at)
        VALUES ('invalid', 'session', 'memory-fresh', NULL, 'now', 'now')`), /NOT NULL/u);
    } finally {
      database.close();
    }
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
});
