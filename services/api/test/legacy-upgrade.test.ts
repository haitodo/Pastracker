import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";

const sql = (file: string) => readFileSync(resolve(import.meta.dirname, "..", file), "utf8");
const upgrade = sql("upgrades/legacy-0001.sql");

function legacyDb() {
  const db = new DatabaseSync(":memory:");
  db.exec(sql("migrations/0001_init.sql"));
  db.exec(sql("migrations/0002_app_icons.sql"));
  // Recreate the columns missing in the old 0001. SQLite allows legacy TEXT
  // keys in BLOB columns, so the test can also verify their stored type.
  db.exec(`
    DROP TABLE cloud_storage_state;
    DROP INDEX idx_app_titles_last_day;
    DROP INDEX idx_web_pages_last_day;
    DROP INDEX idx_archive_day;
    ALTER TABLE app_titles DROP COLUMN last_seen_day;
    ALTER TABLE web_pages DROP COLUMN last_seen_day;
    ALTER TABLE archive_manifests DROP COLUMN partition_day;

    INSERT INTO devices VALUES ('d','PC','windows',NULL,'desktop',0,0);
    INSERT INTO sources VALUES (1,'src-win','d','windows_os','PC',NULL,NULL,NULL,NULL,0,20);
    INSERT INTO api_credentials VALUES ('example','ingest',1,'test-hash',0,NULL,NULL);
    INSERT INTO apps (app_tag, enc_ingest_meta, updated_at) VALUES (X'ab', X'cd', 1);
    INSERT INTO app_titles (title_tag, app_id, enc_title) VALUES (X'aa', 1, X'bb');
    INSERT INTO app_sessions VALUES (1,10,'0193a000-0000-7000-8000-000000000101',20,1,1,0,0);
    INSERT INTO ingest_batches VALUES (45,'0193a000-0000-7000-8000-000000000201',1,10,20,'h',30,1,0);
    INSERT INTO ingest_batches VALUES (49,'pruned',1,10,20,'h2',30,1,0);
    DELETE FROM ingest_batches WHERE batch_seq=49;
    UPDATE sync_sequences SET seq_val=3 WHERE seq_key='meta_seq';
  `);
  return db;
}

it("preserves legacy login, ciphertext, row counts and the pull cursor across pruned batches", () => {
  const db = legacyDb();
  try {
    db.exec("BEGIN;");
    db.exec(upgrade);
    db.exec("COMMIT;");
    expect(db.prepare(`SELECT hex(s.record_id) AS id, hex(a.enc_ingest_meta) AS ciphertext,
      c.secret_hash, hex(t.enc_title) AS title, s.start_at, s.end_at
      FROM app_sessions s JOIN apps a USING(app_id) JOIN app_titles t USING(title_id)
      JOIN sources USING(source_no) JOIN api_credentials c USING(source_no)`).get()).toEqual({
      id: "0193A000000070008000000000000101", ciphertext: "CD", secret_hash: "test-hash",
      title: "BB", start_at: 10, end_at: 20,
    });
    expect(db.prepare("SELECT hot_app_sessions FROM cloud_storage_state").get()?.hot_app_sessions).toBe(1);
    expect(db.prepare("SELECT seq_val FROM sync_sequences WHERE seq_key='meta_seq'").get()?.seq_val).toBe(3);
    expect(db.prepare("SELECT batch_seq FROM ingest_batches WHERE typeof(batch_id)='blob'").get()?.batch_seq).toBe(45);
    const next = db.prepare(`INSERT INTO ingest_batches
      VALUES (NULL, X'01', 1, 21, 30, 'next', 31, 1, 0) RETURNING batch_seq`).get();
    expect(next?.batch_seq).toBe(50);
    expect(() => db.exec(upgrade)).toThrow(/already exists/);
  } finally {
    db.close();
  }
});

it("stops before replacing tables if legacy archives or non-UUID keys require conversion", () => {
  const db = legacyDb();
  try {
    for (const unsafeRow of [
      "UPDATE app_sessions SET record_id = 'not-a-uuid'",
      "INSERT INTO archive_manifests VALUES (X'01','web_visit','2026-10','key',4,1,2,1,10,'sha',NULL,'active',1,NULL)",
    ]) {
      db.exec("BEGIN;");
      db.exec(unsafeRow);
      expect(() => db.exec(upgrade)).toThrow(/CHECK/);
      db.exec("ROLLBACK;");
      expect(db.prepare("SELECT typeof(record_id) AS kind FROM app_sessions").get()?.kind).toBe("text");
    }
  } finally {
    db.close();
  }
});
