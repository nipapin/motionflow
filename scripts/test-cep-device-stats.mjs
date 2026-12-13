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

test("only fixed, filtered caption files survive a device ticket", async () => {
  const state = stats.current(null, 0);
  assert.equal(stats.update(state, issue, 1), 200);
  const logs = {
    "captions-layer.log": "layer=native\nsource=selected\npanel-target=same\nclip=inside\ntrack=enabled\noverlap=another-native\nscale=positive\ngroup-font=on\nclock=aligned\npacket=readable\neditor=readable\nlookup=same\nactive-cue=different",
    "captions-host.log": "1797200000000 createCaptionsFromFile ok 341ms",
    "captions-placement.log": "1ms read_input\n8ms insert_native_caption\n23ms publish_caption_lookup\n29ms complete",
    "metal-status.log": "GPU filter registered\nSoftware fallback: No CEP lookup packet; retaining software rendering\nGPU instance ready",
  };
  const report = { schema: 1, trigger: "request", requestId: state.pending.id, metrics, logs };
  const incoming = await stats.readReport(new Request("http://local", {method:"POST",body:JSON.stringify(report)}));
  assert.ok(incoming);
  assert.equal(stats.update(state, {submit:incoming}, 5), 200);
  assert.deepEqual(state.requested.logs, logs);
  assert.equal(stats.update(state, {submit:incoming}, 6), 409);
  assert.equal(stats.current(state, 6 + stats.retention).requested, undefined);
  for (const bad of [null, [], {"x.log":"secret"}, {"../cuda-status.log":"GPU instance ready"},
    {"cuda-status.log":"GPU instance ready"}, {"constructor":"secret"},
    {"captions-layer.log":"active-cue=private caption"}, {"captions-placement.log":"0ms user_name"},
    {"captions-host.log":"1797200000000 eval ok 0ms"}, {"metal-status.log":"GPU render error: /private/secret"},
    {"metal-status.log": "GPU filter registered\n".repeat(55)+"GPU instance ready"}]) {
    assert.equal(stats.parseReport({...report, logs:bad}), null);
  }
  assert.equal(stats.parseReport({...problem, logs}), null, "automatic errors should never probe a project");
  const windows = { ...metrics, platform:"win32", renderer:"cuda" };
  const cuda = {"cuda-status.log":"CUDA filter registered\nGPU render error: Font family is not installed; publish its DirectWrite family name from CEP\nGPU render error: [other]"};
  assert.deepEqual(stats.parseReport({...problem, metrics:windows, logs:cuda}).logs, cuda);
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

test("Captions requests require a capable panel, keep one preview, then resolve or cancel by ID",()=>{
  const state=stats.current(null,1000);
  const check={...issue,captions:true};
  assert.equal(stats.update(state,{...check,issue:"AEFT"},1000),409);
  assert.equal(stats.update(state,check,1010),200);
  const id=state.pending.id;
  assert.equal(stats.pending(state).request,null);
  assert.deepEqual(stats.pending(state,true).request,{id,host:"PPRO",captions:true,waiting:false});
  assert.equal(stats.update(state,{submit:reply(id)},1020),409);
  const submit=log=>stats.update(state,{submit:stats.parseReport({schema:1,trigger:"request",
    requestId:id,metrics,logs:{"captions-layer.log":log}})},1040);
  assert.equal(submit("layer=no-target"),200);
  assert.equal(stats.pending(state,true).request.waiting,true);
  assert.deepEqual(Object.keys(stats.pending(state,true).request).sort(),["captions","host","id","waiting"]);
  assert.equal(state.pending.preview.logs["captions-layer.log"],"layer=no-target");
  assert.equal(submit("layer=multiple"),409);
  assert.equal(stats.current(state,1010+86400000).pending,undefined);
  assert.equal(stats.update(state,{cancel:"stale"},1030),409);
  assert.equal(submit("layer=native\nsource=linked\nchecked-at=sample\nsamples=different"),200);
  assert.equal(state.pending,undefined);
  assert.match(state.requested.logs["captions-layer.log"],/samples=different/);
  assert.equal(stats.update(state,check,70000),200);
  const next=state.pending.id;
  assert.equal(stats.update(state,{cancel:next},70001),200);
  assert.equal(stats.update(state,{submit:reply(next)},70002),409);
  assert.equal(state.requested.requestId,id);
});

test("the signed panel route only delivers a Captions ticket to a compatible client",async()=>{
  const state=stats.current(null,1000);
  stats.update(state,{...issue,captions:true},1000);
  const deviceStats=async (...args)=>{
    const change=args.at(-1);
    return {state,status:change?stats.update(state,change,1300):200};
  };
  const identity=async()=>({id:9,user_id:"user"});
  const route=load("../app/(main)/api/cep/support/stats/route.ts",{
    "@/lib/cep-stats":stats,"@/lib/cep-auth":{resolveCepBearerUser:identity},
    "@/lib/cep-service":{cepAuth:{authenticate:identity}},"@/app/database/pool":{pool:{}},
    "@/lib/cep-stats-store":{createStatsStore:()=>deviceStats,deviceStats},
  });
  const base="https://example.test/api/cep/support/stats";
  const poll=async (suffix="")=>(await (await route.GET(new Request(base+suffix))).json()).request;
  assert.equal(await poll(),null);
  const ticket=await poll("?captions=1");
  assert.equal(ticket.captions,true);
  const post=log=>route.POST(new Request(base,{method:"POST",body:JSON.stringify({schema:1,trigger:"request",
    requestId:ticket.id,metrics,logs:{"captions-layer.log":log}})}));
  assert.equal((await post("layer=no-sequence")).status,202);
  assert.equal((await poll("?captions=1")).waiting,true);
  assert.equal((await post("layer=native\nsource=playhead\nsamples=unknown")).status,202);
  assert.equal(await poll("?captions=1"),null);
  assert.equal((await post("layer=native")).status,409);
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
  const action=(author,body)=>route.POST(new NextRequest(base+"/api/admin/cep-stats?author_id="+author+"&user_id=12&device_id=dev_77",
    {method:"POST",headers:{origin:base,host:"motionflow.pro"},body:JSON.stringify(body)}));
  assert.equal((await action(3,{host:"AEFT",captions:true})).status,400);
  for(const author of [3,900000001]){
    const body={host:"PPRO",captions:true};
    assert.equal((await action(author,body)).status,200);
    assert.deepEqual(calls.at(-1).at(-1),author===3?{issue:"PPRO",captions:true,operatorId:2}:{...body,operatorId:2});
    const cancel="1be2697b-acd5-431f-af31-9a87cff21db1";
    assert.equal((await action(author,{cancel})).status,200);
    assert.deepEqual(calls.at(-1).at(-1),author===3?{cancel}:{cancel,operatorId:2});
  }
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
