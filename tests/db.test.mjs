import assert from "node:assert/strict";
import test from "node:test";

import { openDatabase, parseDatabaseUrl } from "../src/db/database.mjs";
import { LATEST_MIGRATION, migrateToLatest, migrationStatus } from "../src/db/migrate.mjs";
import { TEST_PG_URL, dialectTest, isolatedDatabaseUrl } from "./helpers/database.mjs";
import { startProxy } from "./chaos/proxy.mjs";

test("database urls parse into dialect settings", () => {
  assert.deepEqual(parseDatabaseUrl("sqlite:data/x.sqlite"), { dialect: "sqlite", path: "data/x.sqlite" });
  assert.deepEqual(parseDatabaseUrl("sqlite:///abs/x.sqlite"), { dialect: "sqlite", path: "/abs/x.sqlite" });
  assert.deepEqual(parseDatabaseUrl("sqlite::memory:"), { dialect: "sqlite", path: ":memory:" });
  assert.equal(parseDatabaseUrl("postgres://u@h/db").dialect, "postgres");
  assert.equal(parseDatabaseUrl("postgresql://u@h/db").dialect, "postgres");
  assert.throws(() => parseDatabaseUrl("mysql://x"), /Unsupported database URL/);
});

dialectTest("migrations apply once and are idempotent", async ({ handle }) => {
  const status = await migrationStatus(handle);
  assert.equal(status.at(-1).name, LATEST_MIGRATION);
  assert.ok(status.every(migration => migration.executedAt));

  assert.deepEqual(await migrateToLatest(handle), []);
});

dialectTest("schema supports upserts, identity ids and json text", async ({ handle }) => {
  const { db } = handle;
  const now = new Date().toISOString();

  await db.insertInto("checkpoints")
    .values({ key: "a", value_json: JSON.stringify({ n: 1 }), updated_at: now })
    .execute();
  await db.insertInto("checkpoints")
    .values({ key: "a", value_json: JSON.stringify({ n: 2 }), updated_at: now })
    .onConflict(oc => oc.column("key").doUpdateSet({ value_json: eb => eb.ref("excluded.value_json") }))
    .execute();

  const row = await db.selectFrom("checkpoints").selectAll().where("key", "=", "a").executeTakeFirstOrThrow();
  assert.deepEqual(JSON.parse(row.value_json), { n: 2 });

  const inserted = await db.insertInto("web_events")
    .values({ received_at: now, kind: "k", event_json: "{}" })
    .returning("id")
    .executeTakeFirstOrThrow();
  assert.equal(typeof inserted.id, "number");

  await db.insertInto("stat_counters").values({ key: "c", value: 1 }).execute();
  await db.updateTable("stat_counters").set(eb => ({ value: eb("value", "+", 41) })).where("key", "=", "c").execute();
  const counter = await db.selectFrom("stat_counters").select("value").where("key", "=", "c").executeTakeFirstOrThrow();
  assert.equal(counter.value, 42);
});

dialectTest("transactions roll back on error", async ({ handle }) => {
  const { db } = handle;

  await assert.rejects(() => db.transaction().execute(async trx => {
    await trx.insertInto("plugin_state")
      .values({ namespace: "n", key: "k", value_json: "1", updated_at: "now" })
      .execute();
    throw new Error("boom");
  }), /boom/);

  const rows = await db.selectFrom("plugin_state").selectAll().execute();
  assert.equal(rows.length, 0);
});

/*
 * A connection that drops while checked out (Postgres failover in
 * the middle of a transaction) must fail that work, not the process:
 * pg emits 'error' on the client, and pg-pool listens only on idle
 * clients.
 */
test("a postgres connection lost while checked out does not crash the process", {
  skip: TEST_PG_URL ? false : "needs BRAINSTEM_TEST_PG_URL"
}, async () => {
  const database = await isolatedDatabaseUrl("postgres");
  const target = new URL(database.url);
  const proxy = await startProxy({ host: target.hostname, port: Number(target.port || 5432) });
  const url = new URL(database.url);
  url.hostname = "127.0.0.1";
  url.port = String(proxy.port);

  const handle = await openDatabase({ url: url.toString(), pool: { max: 1, connectionTimeoutMillis: 1_000 } });
  const crashes = [];
  const onCrash = error => crashes.push(error);
  process.on("uncaughtException", onCrash);

  try {
    const raw = (executor, sql) => executor.executeQuery({ sql, parameters: [], query: { kind: "RawNode" } });

    await assert.rejects(handle.db.connection().execute(async connection => {
      await raw(connection, "select 1");
      // Checked out and between queries when the database goes away.
      proxy.cut();
      await new Promise(resolve => setTimeout(resolve, 100));
      await raw(connection, "select 1");
    }));
    assert.deepEqual(crashes, [], "the lost connection crashed the process");

    // The pool replaces the dead connection once the database is back.
    proxy.heal();
    const result = await raw(handle.db, "select 1 as one");
    assert.equal(result.rows[0].one, 1);
  }
  finally {
    process.off("uncaughtException", onCrash);
    await handle.close();
    await proxy.close();
    await database.drop();
  }
});
