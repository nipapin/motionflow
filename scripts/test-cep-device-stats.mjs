import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import ts from "typescript";

const require = createRequire(import.meta.url);
function load(file, deps = {}) {
  const { outputText } = ts.transpileModule(readFileSync(new URL(file, import.meta.url), "utf8"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  });
  const result = {};
  new Function("exports", "require", outputText)(result, name => Object.hasOwn(deps, name) ? deps[name] : require(name));
  return result;
}
const stats = load("../lib/cep-stats.ts");
const metrics = {
  host:"PPRO", platform:"darwin", arch:"arm64", renderer:"metal", gpuStatus:"fallback", gpuReason:"clock",
  version:"1.0.26", hostVersion:"27.0", osVersion:"26.2.0", nodeVersion:"17.7.2",
  cores:8, ramMB:8192, freeMB:3000, processMB:200, sessionSeconds:50, errors:1,
  hostCalls:7, hostFailed:1, hostSlow:2, hostMaxMs:900, captionCalls:1, timeReads:6, timeMaxMs:530,
  gpuReady:0, gpuFallback:1, gpuErrors:0, gpuAgeMinutes:6,
};
const problem = { schema:1, trigger:"error", action:"captions.render", kind:"gpu", metrics };
const parsed = stats.parseReport(problem);
const issue = { issue:"PPRO", operatorId:7 };
const reply = (id, host = "PPRO") => stats.parseReport({ schema:1, trigger:"request", requestId:id, metrics:{...metrics,host} });

test("fixed schema strips extra fields, rejects free text, oversized and invalid bodies", async () => {
  assert.deepEqual(stats.parseReport({ ...problem, token:"x", metrics:{...metrics, username:"Y", logs:"my private captions"} }),
    { trigger:"error", action:"captions.render", kind:"gpu", metrics });
  for (const bad of [{ hostVersion:"/tmp/secret" }, { gpuReason:"anything" }, { errors:-2 }, { timeReads:NaN }]) {
    assert.equal(stats.parseReport({ ...problem, metrics:{...metrics, ...bad} }), null);
  }
  for (const bad of [{ schema:2 }, { action:"foo" }, { trigger:"shell" }, { trigger:"request", requestId:"/tmp" }]) {
    assert.equal(stats.parseReport({ ...problem, ...bad }), null);
  }
  const read = body => stats.readReport(new Request("http://local", { method:"POST", body }));
  assert.deepEqual(await read(JSON.stringify(problem)), parsed);
  assert.equal(await read(" ".repeat(4100)+JSON.stringify(problem)), null);
  assert.equal(await read("{"), null);
});

test("one host, one reply, one day, independent automatic error records", () => {
  const now=1000000, state=stats.current(null,now);
  assert.equal(stats.update(state,issue,now),200);
  const ticket=state.pending;
  assert.equal(stats.update(state,issue,now),409);
  assert.deepEqual(stats.pending(state),{request:{id:ticket.id,host:"PPRO"}});
  assert.equal(stats.update(state,{submit:reply(ticket.id,"AEFT")},now),409);
  assert.equal(stats.update(state,{submit:parsed},now),200);
  assert.equal(stats.update(state,{submit:parsed},now+50),429);
  assert.equal(stats.pending(stats.current(state,now+86400000)).request,null);
  assert.equal(stats.update(state,{submit:reply(ticket.id)},now+1),200);
  assert.equal(stats.update(state,{submit:reply(ticket.id)},now+2),409);
  assert.equal(stats.update(state,issue,now+3),429);
  assert.equal(stats.update(state,issue,now+70000),200);
  assert.equal(stats.update(state,{submit:reply(ticket.id)},now+72000),409);
  assert.equal(state.errors.length,1);
  assert.equal(state.requested.metrics.host,"PPRO");
  const expired=stats.current(state,now+stats.retention+5);
  assert.equal(expired.errors.length,0);
  assert.equal(expired.requested,undefined);
});

test("non-authenticated clients cannot see pending requests or upload", async () => {
  const route=load("../app/(main)/api/cep/support/stats/route.ts", {
    "@/lib/cep-stats":stats, "@/lib/cep-auth":{resolveCepBearerUser:async()=>null},
    "@/lib/cep-service":{cepAuth:{authenticate:async()=>null}}, "@/app/database/pool":{pool:{}},
    "@/lib/cep-stats-store":{createStatsStore:()=>()=>assert.fail(),deviceStats:()=>assert.fail()},
  });
  for(const method of ["GET","POST"]) assert.equal((await route[method](new Request("https://example.test",{method}))).status,401);
});

test("admin access, same origin and dedicated Odin routing",async()=>{
  let admin=false;
  const calls=[];
  const base="https://motionflow.pro";
  const {NextRequest}=require("next/server");
  const route=load("../app/(main)/api/admin/cep-stats/route.ts", {
    "@/lib/cep-stats":stats, "@/lib/cep-auth":{parseDeviceId:x=>Number(x.slice(4))},
    "@/lib/auth/get-session-user":{getSessionUser:async()=>({email:"test",id:2})},
    "@/lib/packages-admin":{isPackagesAdmin:()=>admin},
    "@/lib/cep-client-registry":{getCepClientByAuthorId:id=>id===3?{client:"gal-cep"}:null},
    "@/lib/odin-packages":{ODIN_PACKAGES_AUTHOR_ID:900000001},
    "@/lib/odin-management":{odinManagementRequest:async (params,body,resource)=>{
      calls.push([resource,params.get("device_id"),body]);return {status:200,state:{errors:[]}};
    }},
    "@/lib/cep-stats-store":{deviceStats:async (owner,change)=>{calls.push([owner,change]);return {status:200,state:{errors:[]}};}},
  });
  const post=async(author,origin,host="PPRO")=>route.POST(new NextRequest(base+"/api/admin/cep-stats?author_id="+author+"&user_id=12&device_id=dev_77",
    { method:"POST",headers:{origin,host:"motionflow.pro"},body:JSON.stringify({host,operatorId:100}) }));
  assert.equal((await post(3,base)).status,403);
  admin=true;
  assert.equal((await post(3,"https://other.invalid")).status,403);
  assert.equal((await post(3,base,"cmd")).status,400);
  assert.equal((await post(5,base)).status,400);
  assert.equal(calls.length,0);
  assert.equal((await post(3,base)).status,200);
  assert.equal((await post(900000001,base)).status,200);
  assert.deepEqual(calls,[[{id:12,deviceId:77,client:"gal-cep"},{issue:"PPRO",operatorId:2}],["cep-stats","dev_77",{host:"PPRO",operatorId:2}]]);
});

test("MySQL binds device, account and brand together under lock and never returns another device's data", async()=>{
  let row, locked=false;
  const db={beginTransaction:async()=>{locked=true;},commit:async()=>{locked=false;},rollback:async()=>{locked=false;},release(){},
    async execute(sql,args){
      if(sql.startsWith("SELECT id")) {
        assert.equal(sql.includes("FOR UPDATE"),locked);
        assert.match(sql,/revoked_at IS NULL/);
        return [args.join() === "21,7,spunkram-cep" ? [{id:21}] : []];
      }
      if(sql.startsWith("SELECT state"))return [row?[row]:[]];
      assert.ok(locked);row={state:args[2]};return [{}];
    }
  };
  const pool={query:async()=>[],execute:async()=>[],getConnection:async()=>db};
  const {deviceStats}=load("../lib/cep-stats-store.ts",{"server-only":{}, "@/lib/db":{getPool:()=>pool},"@/lib/cep-stats":stats});
  const owner={id:7,deviceId:21,client:"spunkram-cep"};
  for(const bad of [{id:8},{deviceId:22},{client:"gal-cep"},{client:"odin-cep"}])assert.equal(await deviceStats({...owner,...bad},issue),null);
  const ticket=(await deviceStats(owner,issue)).state.pending;
  assert.equal((await deviceStats(owner,{submit:reply(ticket.id)})).status,200);
  assert.equal((await deviceStats(owner,{submit:reply(ticket.id)})).status,409);
  assert.deepEqual((await deviceStats(owner)).state.requested.metrics,metrics);
  assert.equal(locked,false);
});
