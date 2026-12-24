// KvStore auf Microsoft SQL Server (2025 Express reicht): eine Tabelle (ns, k, value NVARCHAR(MAX) als JSON, expires),
// Migration beim Start, abgelaufene Einträge gelten sofort als gelöscht und werden regelmässig entfernt.
// ns/k mit binärer Sortierung: der Standard von SQL Server ist case-insensitiv, Sitzungs-IDs (base64url) aber nicht.
import sql from "mssql";
import type { KvEntry, KvStore } from "./store.js";

/** Schema-Stufen; jede läuft genau einmal (Tabelle graph_schema merkt sich die Stufe). */
const MIGRATIONS = [
  `CREATE TABLE graph_kv (
     ns NVARCHAR(100) COLLATE Latin1_General_100_BIN2 NOT NULL,
     k NVARCHAR(350) COLLATE Latin1_General_100_BIN2 NOT NULL,
     value NVARCHAR(MAX) NOT NULL,
     expires DATETIME2(3) NULL,
     updated DATETIME2(3) NOT NULL CONSTRAINT DF_graph_kv_updated DEFAULT SYSUTCDATETIME(),
     CONSTRAINT PK_graph_kv PRIMARY KEY (ns, k),
     CONSTRAINT CK_graph_kv_json CHECK (ISJSON(value) = 1)
   );
   CREATE INDEX IX_graph_kv_expires ON graph_kv (expires) WHERE expires IS NOT NULL;`,
  // ISJSON(x) lässt nur Objekte/Listen zu; Werte wie true oder "text" brauchen ISJSON(x, VALUE) (ab SQL Server 2022)
  `ALTER TABLE graph_kv DROP CONSTRAINT CK_graph_kv_json;
   ALTER TABLE graph_kv ADD CONSTRAINT CK_graph_kv_json CHECK (ISJSON(value, VALUE) = 1);`,
];

const LIVE = "(expires IS NULL OR expires > SYSUTCDATETIME())";

export interface MssqlSettings {
  /** Verbindungszeichenfolge (ADO "Server=…;Database=…" oder mssql://user:pass@host:port/db?encrypt=true) */
  url?: string;
  host?: string;
  port?: number;
  database?: string;
  user?: string;
  password?: string;
  encrypt?: boolean;
  trustServerCertificate?: boolean;
}

/** Verbindungseinstellungen für das mssql-Paket (Zeichenfolge hat Vorrang vor Einzelwerten). */
export function poolConfig(s: MssqlSettings): string | sql.config {
  if (s.url) return s.url;
  if (!s.host || !s.database || !s.user) throw new Error("SQL Server: MSSQL_URL oder MSSQL_HOST/MSSQL_DATABASE/MSSQL_USER/MSSQL_PASSWORD fehlen.");
  return {
    server: s.host,
    port: s.port ?? 1433,
    database: s.database,
    user: s.user,
    password: s.password ?? "",
    options: { encrypt: s.encrypt ?? true, trustServerCertificate: s.trustServerCertificate ?? false, appName: "idiotencloud-graph" },
    pool: { max: 10, min: 0, idleTimeoutMillis: 30_000 },
    connectionTimeout: 15_000,
    requestTimeout: 15_000,
  };
}

/** Ist eine Datenbank eingestellt? */
export const hasMssql = (s: MssqlSettings) => !!(s.url || s.host);

export class MssqlKv implements KvStore {
  private timer?: NodeJS.Timeout;
  private constructor(readonly pool: sql.ConnectionPool) {}

  /** Verbindet, migriert und startet das Aufräumen (alle sweepSeconds). */
  static async connect(s: MssqlSettings, opts: { sweepSeconds?: number } = {}): Promise<MssqlKv> {
    const cfg = poolConfig(s);
    const pool = new sql.ConnectionPool(cfg as sql.config);
    // Fehler im Leerlauf nicht zum Absturz werden lassen; die nächste Abfrage meldet sie
    pool.on("error", () => {});
    await pool.connect();
    const store = new MssqlKv(pool);
    await store.migrate();
    const every = (opts.sweepSeconds ?? 600) * 1000;
    if (every > 0) {
      store.timer = setInterval(() => void store.sweep().catch(() => {}), every);
      store.timer.unref();
    }
    return store;
  }

  async migrate() {
    const tx = new sql.Transaction(this.pool);
    await tx.begin();
    try {
      // nur eine Instanz migriert gleichzeitig (Sperre gilt bis zum Ende der Transaktion)
      await new sql.Request(tx).query("EXEC sp_getapplock @Resource = 'idiotencloud-graph-schema', @LockMode = 'Exclusive', @LockOwner = 'Transaction', @LockTimeout = 30000");
      await new sql.Request(tx).query("IF OBJECT_ID(N'dbo.graph_schema', N'U') IS NULL CREATE TABLE graph_schema (version INT NOT NULL)");
      const r = await new sql.Request(tx).query<{ version: number }>("SELECT TOP 1 version FROM graph_schema");
      let v = r.recordset[0]?.version ?? 0;
      if (!r.recordset.length) await new sql.Request(tx).query("INSERT INTO graph_schema (version) VALUES (0)");
      for (; v < MIGRATIONS.length; v++) await new sql.Request(tx).batch(MIGRATIONS[v]);
      await new sql.Request(tx).input("v", sql.Int, v).query("UPDATE graph_schema SET version = @v");
      await tx.commit();
    } catch (e) {
      await tx.rollback().catch(() => {});
      throw e;
    }
  }

  /** Abgelaufene Einträge entfernen; liefert die Anzahl. */
  async sweep(): Promise<number> {
    const r = await this.pool.request().query("DELETE FROM graph_kv WHERE expires IS NOT NULL AND expires <= SYSUTCDATETIME()");
    return r.rowsAffected[0] ?? 0;
  }

  async ping(): Promise<void> {
    await this.pool.request().query("SELECT 1 AS ok");
  }

  private req(ns: string, key?: string) {
    const r = this.pool.request().input("ns", sql.NVarChar(100), ns);
    return key === undefined ? r : r.input("k", sql.NVarChar(350), key);
  }

  async get<T>(ns: string, key: string): Promise<T | undefined> {
    const r = await this.req(ns, key).query<{ value: string }>(`SELECT value FROM graph_kv WHERE ns = @ns AND k = @k AND ${LIVE}`);
    const v = r.recordset[0]?.value;
    return v === undefined ? undefined : (JSON.parse(v) as T);
  }

  async put<T>(ns: string, key: string, value: T, ttlSeconds?: number): Promise<void> {
    // MERGE mit HOLDLOCK: Einfügen oder Ändern ohne Wettlauf zwischen Instanzen
    await this.req(ns, key)
      .input("v", sql.NVarChar(sql.MAX), JSON.stringify(value))
      .input("ttl", sql.Int, ttlSeconds ? Math.ceil(ttlSeconds) : null)
      .query(`MERGE graph_kv WITH (HOLDLOCK) AS t
              USING (SELECT @ns AS ns, @k AS k) AS s ON t.ns = s.ns AND t.k = s.k
              WHEN MATCHED THEN UPDATE SET value = @v,
                expires = CASE WHEN @ttl IS NULL THEN NULL ELSE DATEADD(second, @ttl, SYSUTCDATETIME()) END,
                updated = SYSUTCDATETIME()
              WHEN NOT MATCHED THEN INSERT (ns, k, value, expires)
                VALUES (@ns, @k, @v, CASE WHEN @ttl IS NULL THEN NULL ELSE DATEADD(second, @ttl, SYSUTCDATETIME()) END);`);
  }

  async putIfAbsent<T>(ns: string, key: string, value: T, ttlSeconds?: number): Promise<boolean> {
    // MERGE mit HOLDLOCK sperrt den Schlüsselbereich: genau eine Instanz legt an bzw. übernimmt einen abgelaufenen Eintrag
    const r = await this.req(ns, key)
      .input("v", sql.NVarChar(sql.MAX), JSON.stringify(value))
      .input("ttl", sql.Int, ttlSeconds ? Math.ceil(ttlSeconds) : null)
      .query(`MERGE graph_kv WITH (HOLDLOCK) AS t
              USING (SELECT @ns AS ns, @k AS k) AS s ON t.ns = s.ns AND t.k = s.k
              WHEN MATCHED AND t.expires IS NOT NULL AND t.expires <= SYSUTCDATETIME() THEN UPDATE SET value = @v,
                expires = CASE WHEN @ttl IS NULL THEN NULL ELSE DATEADD(second, @ttl, SYSUTCDATETIME()) END,
                updated = SYSUTCDATETIME()
              WHEN NOT MATCHED THEN INSERT (ns, k, value, expires)
                VALUES (@ns, @k, @v, CASE WHEN @ttl IS NULL THEN NULL ELSE DATEADD(second, @ttl, SYSUTCDATETIME()) END);`);
    return (r.rowsAffected[0] ?? 0) === 1;
  }

  async delete(ns: string, key: string): Promise<void> {
    await this.req(ns, key).query("DELETE FROM graph_kv WHERE ns = @ns AND k = @k");
  }

  async list<T>(ns: string, prefix = ""): Promise<KvEntry<T>[]> {
    // SUBSTRING statt LIKE: kein Maskieren von % _ [ im Präfix nötig; DATALENGTH zählt anders als LEN auch Leerzeichen am Ende
    const r = await this.req(ns)
      .input("p", sql.NVarChar(350), prefix)
      .query<{ k: string; value: string }>(`SELECT k, value FROM graph_kv WHERE ns = @ns AND SUBSTRING(k, 1, DATALENGTH(@p) / 2) = @p AND ${LIVE} ORDER BY k`);
    return r.recordset.map((x) => ({ key: x.k, value: JSON.parse(x.value) as T }));
  }

  async close(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    await this.pool.close();
  }
}
