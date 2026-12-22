// Exercise the actual workerd D1 binding, including SQLite blob cursors,
// multi-value SQL bindings and PSTA verification. No remote resources.
const { createRequire } = require("node:module");
const { Miniflare, convertV4MiniflareOptions = options => options } = createRequire(require.resolve("wrangler"))("miniflare");
const { readdirSync, readFileSync } = require("node:fs");
const { createHmac, randomUUID, randomBytes } = require("node:crypto");
const assert = require("node:assert/strict");

async function test() {
  const mf = new Miniflare(convertV4MiniflareOptions({
    cf:false,
    modules: true, scriptPath: ".wrangler/bounded-test/index.js",
    compatibilityDate: "2026-12-01", bindings: {TOKEN_PEPPER: "local-test"},
    d1Databases: ["DB"], r2Buckets:["ARCHIVE_BUCKET"],
  }));
  try {
    const db = await mf.getD1Database("DB");
    for (const file of readdirSync("migrations").filter(f => f.endsWith(".sql")).sort()) {
      const sql = readFileSync("migrations/"+file,"utf8").replace(/--.*$/gm, "");
      const queries = sql.split(";").map(s => s.trim()).filter(Boolean);
      await db.batch(queries.map(q => db.prepare(q)));
    }
    const secret = randomBytes(16).toString("hex");
    const hash = createHmac("sha256","local-test").update(secret).digest("hex");
    await db.prepare("INSERT INTO api_credentials (token_id,scope,secret_hash,created_at) VALUES ('app001','app_sync',?,?)")
      .bind(hash,Date.now()).run();
    async function call(path, data, auth = "pst_app_app001."+secret) {
      const res = await mf.dispatchFetch("https://test.local/"+path,{
        method:data?"POST":"GET", headers:{authorization:"Bearer "+auth,"content-type":"application/json"},
        body:data ? JSON.stringify(data) : undefined,
      });
      assert.equal(res.status,path==="v1/admin/sources" ? 201 : 200,path);
      return res.json();
    }
    const { token_once } = await call("v1/admin/sources",{
      device_id:"test-device",device_name:"test",os:"windows",device_type:"desktop",
      source_id:"local-win",source_type:"windows_os",name:"local",
    });
    const old = Math.floor(Date.now()/86400000-100)*86400000;
    const records=Array.from({length:81}, (_,i)=>({
      record_id:randomUUID(),kind:"app_session",start_at:old,end_at:old+2000,
      app_tag:randomBytes(16).toString("hex"),title_tag:randomBytes(16).toString("hex"),
      enc_app_meta:randomBytes(200).toString("base64url"),enc_window_title:randomBytes(900).toString("base64url"),
      title_bf:[i===0?1:0,0,0,0,0,0,0,0],
      title_pbits_b64:randomBytes(72).toString("base64url"),
    }));
    const post={schema_version:3,batches:[{source_id:"local-win",batch_id:randomUUID(),records}]};
    const ack = await call("v2/ingest",post,token_once);
    assert.equal(ack.results[0].accepted_count,81);
    assert.equal((await call("v2/ingest",post,token_once)).results[0].status,"already_committed");
    const hits=await call("v1/history/search?bf=1&skip_r2=1");
    assert.deepEqual(hits.app_items.map(item=>item.record_id),[records[0].record_id]);
    const ids=new Set();
    let cursor="";
    for(let i=0;i<20;i++) {
      const page=await call("v1/sync/pull?paged=1&cursor="+cursor+(i===0?"&include_storage=1":"&page_records=10"));
      assert.ok(page.records.length <= (i===0?5:10));
      assert.ok(page.records.length <= 20 && page.records.length);
      for(const {record} of page.records) {
        assert(!ids.has(record.record_id));
        ids.add(record.record_id);
        const expected=records.find(r => r.record_id === record.record_id);
        assert.equal(record.enc_window_title,expected.enc_window_title);
        assert.equal(record.enc_app_meta,expected.enc_app_meta);
      }
      if(!page.has_more_batches) break;
      cursor=page.pull_cursor;
      assert.ok(cursor);
    }
    assert.equal(ids.size,81);
    let total=0;
    for(let i=0;i<15;i++){
      const run=await call("v1/admin/archive/run",{max_days:1});
      assert.ok(run.archived_records > 0 && run.archived_records < 64);
      total+=run.archived_records;
      if(total>=81) break;
    }
    assert.equal(total,81);
    const s=await call("v1/admin/archive/status");
    assert.equal(s.archive_pending_days,0);
    assert.equal(s.r2_total_records,81);
    assert.equal(s.archive_cursor,null);
    assert.equal(s.d1_hot_counts.app_session,0);
    await (await mf.getWorker()).scheduled({scheduledTime:old,cron:"*/5 * * * *"});
    console.log("workerd verified",ids.size,"unique records,",s.r2_active_manifests,"verified R2 segments");
  } finally {
    await mf.dispose();
  }
}
test().catch(err=>{ console.error(err);process.exitCode=1; });
