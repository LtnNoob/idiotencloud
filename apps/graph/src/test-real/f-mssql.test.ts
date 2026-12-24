// Echt: KvStore auf SQL Server (nur mit MSSQL_URL bzw. MSSQL_HOST in der dev.env).
import { test } from "node:test";
import assert from "node:assert/strict";

process.env.OIDC_ISSUER ??= "https://auth.wolke.example/realms/idiotencloud";
const { config } = await import("../config.js");
const { MssqlKv, hasMssql } = await import("../lib/mssqlstore.js");

const skip = !hasMssql(config.mssql) && "keine SQL-Server-Verbindung eingestellt (MSSQL_URL)";

test("echt: MssqlKv – Migration, put/get/list (case-sensitiv), TTL, delete, sweep", { skip }, async () => {
  const s = await MssqlKv.connect(config.mssql, { sweepSeconds: 0 });
  const ns = `test-real-${Date.now()}`;
  try {
    await s.migrate(); // zweimal ist harmlos
    await s.put(ns, "Abc", { a: 1, t: "äöü €" });
    await s.put(ns, "abc", [1, 2]);
    await s.put(ns, "x%_[", "text");
    assert.deepEqual(await s.get(ns, "Abc"), { a: 1, t: "äöü €" });
    assert.deepEqual(await s.get(ns, "abc"), [1, 2]);
    await s.put(ns, "Abc", { a: 2 });
    assert.deepEqual(await s.get(ns, "Abc"), { a: 2 });
    assert.deepEqual((await s.list(ns, "x%")).map((e) => e.key), ["x%_["]);
    assert.equal((await s.list(ns)).length, 3);
    await s.put(ns, "kurz", true, 1);
    assert.equal(await s.get(ns, "kurz"), true);
    await new Promise((r) => setTimeout(r, 2100));
    assert.equal(await s.get(ns, "kurz"), undefined);
    assert.ok((await s.sweep()) >= 1);
    assert.equal(await s.putIfAbsent(ns, "sperre", { a: 1 }, 1), true);
    assert.equal(await s.putIfAbsent(ns, "sperre", { a: 2 }, 1), false);
    const race = await Promise.all([1, 2, 3, 4].map((i) => s.putIfAbsent(ns, "rennen", i, 60)));
    assert.equal(race.filter(Boolean).length, 1, "genau eine gewinnt");
    await new Promise((r) => setTimeout(r, 2100));
    assert.equal(await s.putIfAbsent(ns, "sperre", { a: 3 }, 1), true, "abgelaufen zählt als frei");
    await s.delete(ns, "abc");
    assert.equal(await s.get(ns, "abc"), undefined);
  } finally {
    for (const e of await s.list(ns)) await s.delete(ns, e.key);
    await s.close();
  }
});
