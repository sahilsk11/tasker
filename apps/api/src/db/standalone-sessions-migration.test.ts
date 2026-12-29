import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import SqliteDatabase from "better-sqlite3";
import { copyMigrationsBefore } from "./copy-migrations-before.js";
import { migrate } from "./migrate.js";
import {
  DUPLICATE_SCOPED_IDENTITY,
  LEGACY_SEED,
  rowsMatch,
  SCOPED_IDENTITY_ALLOWED,
  UPGRADE_STEPS,
  type Row
} from "./standalone-sessions-scenario.js";

const migrationsDirectory = new URL("../../migrations", import.meta.url).pathname;
const d1MigrationsDirectory = new URL("../../d1/migrations", import.meta.url).pathname;
const SQLITE_MIGRATION = "000021_standalone_sessions.up.sql";
const D1_MIGRATION = "0006_standalone_sessions.sql";
/** Rollback scripts predate this, so downgrade coverage stops just before it. */
const DROP_SEARCH_MIGRATION = "000024_drop_task_memory_search.up.sql";

void test("SQLite downgrade refuses to discard standalone conversations", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tasker-standalone-session-downgrade-"));
  const databasePath = join(dir, "tasker.sqlite");
  try {
    const beforeDrop = join(dir, "migrations");
    await copyMigrationsBefore(migrationsDirectory, beforeDrop, DROP_SEARCH_MIGRATION);
    migrate({ databasePath, migrationsDirectory: beforeDrop });
    const sql = await readFile(join(migrationsDirectory, "000021_standalone_sessions.down.sql"), "utf8");
    const rollbackSearch = await readFile(join(migrationsDirectory, "000022_standalone_memory_search.down.sql"), "utf8");
    const database = new SqliteDatabase(databasePath);
    try {
      database.pragma("foreign_keys = ON");
      const rollback = database.transaction(() => database.exec(sql));
      database.exec(`
        INSERT INTO tasks (id, title) VALUES ('task', 'Linked task');
        INSERT INTO sessions (id, provider) VALUES ('standalone', 't3');
        INSERT INTO session_messages (id, session_id, external_id, ordinal, role, text, content_hash)
        VALUES ('message', 'standalone', 'external', 0, 'user', 'Keep this', 'hash');
      `);
      assert.throws(rollback, /cannot_downgrade_with_standalone_sessions/u);
      assert.deepEqual(database.prepare("SELECT text FROM session_messages").all(), [{ text: "Keep this" }]);

      database.exec("UPDATE sessions SET task_id = 'task' WHERE id = 'standalone'");
      database.exec(rollbackSearch);
      rollback();
      assert.deepEqual(database.prepare("SELECT text FROM task_session_messages").all(), [{ text: "Keep this" }]);
      assert.deepEqual(database.pragma("foreign_key_check"), []);
    } finally {
      database.close();
    }
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});

void test("SQLite upgrade preserves linked sessions and guards standalone sessions", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tasker-standalone-sessions-"));
  const previousDirectory = join(dir, "previous");
  const databasePath = join(dir, "tasker.sqlite");

  try {
    await mkdir(previousDirectory);
    for (const filename of await readdir(migrationsDirectory)) {
      if (filename.endsWith(".up.sql") && filename < SQLITE_MIGRATION) {
        await copyFile(join(migrationsDirectory, filename), join(previousDirectory, filename));
      }
    }

    migrate({ databasePath, migrationsDirectory: previousDirectory });
    const legacy = new SqliteDatabase(databasePath);
    legacy.pragma("foreign_keys = ON");
    try {
      for (const statement of LEGACY_SEED) {
        legacy.prepare(statement).run();
      }
    } finally {
      legacy.close();
    }

    // The runner applies the migration in one transaction with foreign keys ON.
    await copyFile(join(migrationsDirectory, SQLITE_MIGRATION), join(previousDirectory, SQLITE_MIGRATION));
    migrate({ databasePath, migrationsDirectory: previousDirectory });
    migrate({ databasePath, migrationsDirectory: previousDirectory });

    const database = new SqliteDatabase(databasePath);
    database.pragma("foreign_keys = ON");
    try {
      assert.equal(database.pragma("foreign_keys", { simple: true }), 1);
      for (const step of UPGRADE_STEPS) {
        for (const statement of step.exec ?? []) {
          database.prepare(statement).run();
        }
        const actual = database.prepare(step.query).all() as Row[];
        assert.ok(
          rowsMatch(actual, step.expect),
          `${step.name}\nactual: ${JSON.stringify(actual)}\nexpected: ${JSON.stringify(step.expect)}`
        );
      }

      for (const statement of SCOPED_IDENTITY_ALLOWED) {
        database.prepare(statement).run();
      }
      assert.throws(
        () => database.prepare(DUPLICATE_SCOPED_IDENTITY).run(),
        /UNIQUE constraint failed/u
      );
    } finally {
      database.close();
    }
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});

void test("local D1 upgrades preserve sessions and drop the search index", { timeout: 180_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "tasker-standalone-sessions-d1-"));
  const migrationsDir = join(dir, "migrations");
  const persistTo = join(dir, "state");
  const configPath = join(dir, "wrangler.toml");
  // wrangler does not export its bin, so locate it through the main entry point.
  const wranglerBin = join(
    dirname(createRequire(import.meta.url).resolve("wrangler")),
    "..",
    "bin",
    "wrangler.js"
  );

  const wrangler = (...args: string[]): string =>
    execFileSync(
      process.execPath,
      [wranglerBin, ...args, "--local", "--config", configPath, "--persist-to", persistTo],
      {
        cwd: dir,
        encoding: "utf8",
        env: { ...process.env, CI: "1", WRANGLER_SEND_METRICS: "false" },
        stdio: ["ignore", "pipe", "pipe"]
      }
    );
  let statementFileCount = 0;
  const execute = (statements: readonly string[]): ReadonlyArray<{ results: Row[] }> => {
    const filePath = join(dir, `statements-${String(statementFileCount++)}.sql`);
    writeFileSync(filePath, `${statements.join(";\n")};\n`);
    return JSON.parse(wrangler("d1", "execute", "tasker", "--file", filePath, "--json")) as Array<{
      results: Row[];
    }>;
  };

  try {
    await mkdir(migrationsDir);
    await writeFile(
      configPath,
      [
        'name = "tasker-d1-migration-test"',
        'compatibility_date = "2026-11-03"',
        "[[d1_databases]]",
        'binding = "DB"',
        'database_name = "tasker"',
        'database_id = "00000000-0000-0000-0000-000000000000"',
        'migrations_dir = "migrations"'
      ].join("\n")
    );
    for (const filename of await readdir(d1MigrationsDirectory)) {
      if (filename < D1_MIGRATION) {
        await copyFile(join(d1MigrationsDirectory, filename), join(migrationsDir, filename));
      }
    }
    wrangler("d1", "migrations", "apply", "tasker");

    const seeded = execute(LEGACY_SEED);
    assert.equal(seeded.length, LEGACY_SEED.length);

    await copyFile(join(d1MigrationsDirectory, D1_MIGRATION), join(migrationsDir, D1_MIGRATION));
    wrangler("d1", "migrations", "apply", "tasker");

    const statements: string[] = [];
    const queryIndexes: number[] = [];
    for (const step of UPGRADE_STEPS) {
      statements.push(...(step.exec ?? []));
      queryIndexes.push(statements.push(step.query) - 1);
    }
    const results = execute(statements);
    UPGRADE_STEPS.forEach((step, index) => {
      const queryIndex = queryIndexes[index];
      assert.ok(queryIndex != null);
      const actual = results[queryIndex]?.results ?? [];
      assert.ok(
        rowsMatch(actual, step.expect),
        `${step.name}\nactual: ${JSON.stringify(actual)}\nexpected: ${JSON.stringify(step.expect)}`
      );
    });

    execute(SCOPED_IDENTITY_ALLOWED);
    assert.throws(
      () => execute([DUPLICATE_SCOPED_IDENTITY]),
      (error: unknown) =>
        JSON.stringify(error, ["stdout", "stderr", "message"]).includes(
          "UNIQUE constraint failed"
        )
    );

    // Seed rows while the index triggers exist, then apply everything after 0006.
    execute([
      "INSERT INTO tasks (id, title) VALUES ('keep-task', 'Kept task')",
      "INSERT INTO sessions (id, task_id, provider) VALUES ('keep-session', 'keep-task', 't3')",
      `INSERT INTO session_messages (id, session_id, external_id, ordinal, role, text, content_hash)
       VALUES ('keep-message', 'keep-session', 'keep', 0, 'user', 'keep me', 'hash')`
    ]);
    for (const filename of await readdir(d1MigrationsDirectory)) {
      if (filename > D1_MIGRATION) {
        await copyFile(join(d1MigrationsDirectory, filename), join(migrationsDir, filename));
      }
    }
    wrangler("d1", "migrations", "apply", "tasker");
    wrangler("d1", "migrations", "apply", "tasker");
    const after = execute([
      "UPDATE session_messages SET text = 'still writable' WHERE id = 'keep-message'",
      "SELECT text FROM session_messages WHERE id = 'keep-message'",
      "SELECT name FROM sqlite_master WHERE name LIKE '%task_memory%' OR sql LIKE '%task_memory%'"
    ]);
    assert.deepEqual(after[1]?.results, [{ text: "still writable" }]);
    assert.deepEqual(after[2]?.results, []);
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});
