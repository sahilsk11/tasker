import { copyFile, mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";

/** Copy the up migrations older than `filename`, to test a database as it was before it. */
export async function copyMigrationsBefore(source: string, target: string, filename: string): Promise<void> {
  await mkdir(target, { recursive: true });
  for (const migration of await readdir(source)) {
    if (migration.endsWith(".up.sql") && migration < filename) {
      await copyFile(join(source, migration), join(target, migration));
    }
  }
}
