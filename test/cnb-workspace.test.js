import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { normalizeCnb, CnbApi, CnbApiError, parseCnbEndpoint, resolveCnbAndConnect } from "../build/services/cnb-workspace.js";
import { SSHConnectionManager } from "../build/services/ssh-connection-manager.js";
import { CommandLineParser } from "../build/cli/command-line-parser.js";
import { ToolError } from "../build/utils/tool-error.js";

const config=normalizeCnb({repo:"team/demo",branch:"main",autoWake:true,wakeTimeoutMs:10000});
const running={slug:config.repo,branch:config.branch,status:"running",sn:"new-sn"};
const detail={ssh:"ssh opaque-user.1@cnb.space",remoteSsh:"opaque-user.1@cnb.space"};
function scenario(sequences, detailResponses=[detail], start={sn:"new-sn"}){
 let time=0, calls={list:0,start:0,detail:0,connect:0};
 const api={
  async list(){return sequences[Math.min(calls.list++,sequences.length-1)]},
  async start(){calls.start++;if(start instanceof Error)throw start;return start;},
  async detail(){const response=detailResponses[Math.min(calls.detail++,detailResponses.length-1)];if(response instanceof Error)throw response;return response;}
 };
 return {api,calls,hooks:{now:()=>time,wait:async ms=>{time+=ms}},connect:async()=>{calls.connect++}};
}
test("existing workspace connects without a start request",async()=>{
 const s=scenario([[running]]);
 await resolveCnbAndConnect(config,s.api,s.connect,true,s.hooks);
 assert.deepEqual(s.calls,{list:1,start:0,detail:1,connect:1});
});
test("closed workspace wakes once, polls and connects",async()=>{
 const s=scenario([[],[],[running]],[{},detail]);
 await resolveCnbAndConnect(config,s.api,s.connect,true,s.hooks);
 assert.equal(s.calls.start,1);assert.equal(s.calls.connect,1);assert.equal(s.calls.detail,2);
});
test("start result without SN still sends exactly one POST",async()=>{
 const s=scenario([[],[],[],[running]],[detail],{});
 await resolveCnbAndConnect(config,s.api,s.connect,true,s.hooks);
 assert.equal(s.calls.start,1);
});
test("read-only job operation never wakes a closed workspace",async()=>{
 const s=scenario([[]]);
 await assert.rejects(resolveCnbAndConnect(config,s.api,s.connect,false,s.hooks),/autoWake is disabled/);
 assert.equal(s.calls.start,0);
});
test("autoWake defaults off",async()=>{
 const s=scenario([[]]);
 await assert.rejects(resolveCnbAndConnect(normalizeCnb({repo:"team/demo"}),s.api,s.connect,true,s.hooks),/disabled/);
 assert.equal(s.calls.start,0);
});
test("network handshake failure retries connection, not start",async()=>{
 const s=scenario([[running]]);
 await resolveCnbAndConnect(config,s.api,async()=>{
  if(++s.calls.connect===1)throw new ToolError("SSH_CONNECTION_TIMEOUT","timed out",true);
 },true,s.hooks);
 assert.equal(s.calls.connect,2);assert.equal(s.calls.start,0);
});
test("host key failure is fatal and never replayed",async()=>{
 const s=scenario([[running]]);
 await assert.rejects(resolveCnbAndConnect(config,s.api,async()=>{
  s.calls.connect++;throw new ToolError("SSH_CONNECTION_FAILED","host key verification failed",true);
 },true,s.hooks),/host key/);
 assert.equal(s.calls.connect,1);assert.equal(s.calls.start,0);
});
test("ambiguous start result is not retried",async()=>{
 const s=scenario([[]],[detail],new CnbApiError(0,"unknown"));
 await assert.rejects(resolveCnbAndConnect(config,s.api,s.connect,true,s.hooks),/unknown/);
 assert.equal(s.calls.start,1);
});
test("readiness deadline bounded",async()=>{
 const s=scenario([[]],[detail],{});
 await assert.rejects(resolveCnbAndConnect(config,s.api,s.connect,true,s.hooks),/SSH-ready/);
 assert.equal(s.calls.start,1);assert.equal(s.calls.connect,0);
});
test("ambiguous active workspace refused",async()=>{
 const s=scenario([[running,{...running,sn:"other"}]]);
 await assert.rejects(resolveCnbAndConnect(config,s.api,s.connect,true,s.hooks),/Multiple active/);
 assert.equal(s.calls.start,0);
});
test("SSH command is parsed, never executed, and host restricted",()=>{
 assert.deepEqual(parseCnbEndpoint(detail),{host:"cnb.space",port:22,username:"opaque-user.1"});
 assert.equal(parseCnbEndpoint({ssh:"ssh -p 2200 root@ssh.cnb.space"}).port,2200);
 for(const ssh of ["ssh root@notcnb.space","ssh root@cnb.space.evil.example","ssh -o ProxyCommand=bad root@cnb.space","ssh root@cnb.space;whoami"])
  assert.throws(()=>parseCnbEndpoint({ssh}));
});
test("API uses official endpoint, pagination, read and POST payload",async()=>{
 const calls=[];
 const api=new CnbApi("test-token",async(url,opts)=>{
  calls.push([new URL(url),opts]);assert.equal(opts.headers.Authorization,"Bearer test-token");
  if(url.includes("/list?")){
   const page=new URL(url).searchParams.get("page");
   assert.equal(new URL(url).searchParams.get("slug"),"team/demo");
   return Response.json({list:[running],hasMore:page==="1"});
  }
  if(url.endsWith("/start")){assert.equal(opts.method,"POST");assert.deepEqual(JSON.parse(opts.body),{branch:"main"});return Response.json({sn:"new-sn"});}
  assert.ok(url.endsWith("/workspace/detail/new-sn"));return Response.json(detail);
 });
 assert.equal((await api.list(config,Date.now()+10000)).length,2);
 assert.equal((await api.start(config,Date.now()+10000)).sn,"new-sn");
 assert.equal((await api.detail(config,"new-sn",Date.now()+10000)).ssh,detail.ssh);
 assert.equal(calls.length,4);
});
test("config parser accepts explicit CNB target without static SSH address",()=>{
 const dir=mkdtempSync(path.join(tmpdir(),"cnb-test-"));
 const argv=process.argv;
 try {
  const file=path.join(dir,"config.json");
  writeFileSync(file,JSON.stringify({dev:{cnb:{repo:"team/demo",autoWake:true},privateKey:"~/.ssh/id_rsa"}}));
  process.argv=["node","test","--config-file",file];
  const parsed=CommandLineParser.parseArgs();
  assert.equal(parsed.configs.dev.cnb.repo,"team/demo");
  assert.equal(parsed.configs.dev.cnb.autoWake,true);
  assert.equal(parsed.configs.dev.username,"CNB (dynamic)");
 }finally{process.argv=argv;rmSync(dir,{recursive:true,force:true});}
});
test("connection manager single-flights concurrent CNB requests and re-resolves on later connect",async()=>{
 const m=SSHConnectionManager.getInstance();
 const original=m.connectCnb;
 let calls=0;
 m.setConfig({dev:{host:"placeholder",port:22,username:"dynamic",cnb:config}});
 try{
  m.connectCnb=async()=>{calls++;await new Promise(resolve=>setTimeout(resolve,10));};
  await Promise.all([m.connect("dev"),m.connect("dev"),m.connect("dev")]);
  assert.equal(calls,1);
  await m.connect("dev");assert.equal(calls,2);
  await m.connectAll();assert.equal(calls,2); // pre-connect skips CNB
 }finally{m.connectCnb=original;m.disconnect();}
});
test("job-start permits wake; job status/list/kill do not",async()=>{
 const m=SSHConnectionManager.getInstance();const original=m.runCommandInternal;
 m.setConfig({dev:{host:"placeholder",port:22,username:"dynamic",cnb:config}});
 const flags=[];
 try {
  m.runCommandInternal=async(_cmd,_dir,_name,opts)=>{flags.push(opts.allowCnbWake);return "mock";};
  const job=await m.jobStart("echo test",undefined,"dev");
  await m.jobStatus(job.jobId,{},"dev");await m.jobList(2,"dev");await m.jobKill(job.jobId,"dev");
  assert.deepEqual(flags,[true,false,false,false]);
 }finally{m.runCommandInternal=original;m.disconnect();}
});

test("duplicate CNB target aliases are rejected",()=>{
 const m=SSHConnectionManager.getInstance();
 const entry={host:"placeholder",port:22,username:"dynamic",cnb:config};
 assert.throws(()=>m.setConfig({one:entry,two:entry}),/Duplicate CNB/);
});
