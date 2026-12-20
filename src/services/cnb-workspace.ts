import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import path from "node:path";
import type { CnbWorkspaceConfig } from "../models/types.js";
import { ToolError } from "../utils/tool-error.js";

const exec = promisify(execFile);
const API = "https://api.cnb.cool";
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

export function normalizeCnb(value: unknown): CnbWorkspaceConfig | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("cnb must be an object");
  const c = value as Record<string, unknown>;
  const repo = typeof c.repo === "string" ? c.repo.trim() : "";
  const segments = repo.split("/");
  if (segments.length < 2 || segments.some(s => !/^[\w.-]+$/.test(s) || [".", "..", "-"].includes(s))) {
    throw new Error("cnb.repo must be a full organization/repository path");
  }
  const branch = c.branch === undefined ? "main" : c.branch;
  if (typeof branch !== "string" || !branch || branch.length > 250 || /[\s\x00-\x1f]/.test(branch)) {
    throw new Error("cnb.branch must be a non-empty branch or tag");
  }
  if (c.autoWake !== undefined && typeof c.autoWake !== "boolean") throw new Error("cnb.autoWake must be boolean");
  const wakeTimeoutMs = c.wakeTimeoutMs === undefined ? 120000 : c.wakeTimeoutMs;
  if (typeof wakeTimeoutMs !== "number" || !Number.isInteger(wakeTimeoutMs) || wakeTimeoutMs < 5000 || wakeTimeoutMs > 600000) {
    throw new Error("cnb.wakeTimeoutMs must be 5000..600000");
  }
  if (c.knownHostsFile !== undefined && (typeof c.knownHostsFile !== "string" || !c.knownHostsFile.trim())) {
    throw new Error("cnb.knownHostsFile must be a path");
  }
  return { repo, branch, autoWake: c.autoWake === true, wakeTimeoutMs,
    knownHostsFile: c.knownHostsFile === undefined ? undefined : path.resolve(c.knownHostsFile.replace(/^~[\\/]/, homedir()+path.sep)) };
}

// The token is read only on demand and never logged or passed as an argv value.
export async function getCnbToken(): Promise<string> {
  let token = (process.env.CNB_TOKEN || process.env.CNB_ACCESS_TOKEN || "").trim();
  // Optional bridge to the existing PC2 Windows Credential Manager provider. No web server needed.
  if (!token && process.env.CNB_MANAGER_DIR) {
    const dir = path.resolve(process.env.CNB_MANAGER_DIR);
    const python = process.platform === "win32"
      ? path.join(dir, ".venv", "Scripts", "python.exe")
      : path.join(dir, ".venv", "bin", "python");
    try {
      const result = await exec(python, ["-c", "import storage; print(storage.get_token())"], {cwd: dir, timeout: 10000, windowsHide: true, maxBuffer: 16384});
      token = result.stdout.trim();
    } catch {
      throw new ToolError("SSH_CONNECTION_FAILED", "CNB Manager credential provider failed; configure CNB_TOKEN or check CNB_MANAGER_DIR", false);
    }
  }
  if (!token || /\s/.test(token)) throw new ToolError("SSH_CONNECTION_FAILED", "Configure CNB_TOKEN or CNB_MANAGER_DIR (existing credential store)", false);
  return token;
}

export type Workspace = { slug?: string; branch?: string; sn?: string; status?: string };
export type SshEndpoint = { host: string; port: number; username: string };
type Detail = { ssh?: string; remoteSsh?: string };

export class CnbApiError extends Error {
  constructor(public readonly status: number, message: string) { super(message); }
}

export class CnbApi {
  constructor(private readonly token: string, private readonly fetcher: typeof fetch = fetch) {}

  private async request(method: string, pathname: string, deadline: number, body?: object): Promise<Record<string, unknown>> {
    const timeout = Math.min(15000, deadline - Date.now());
    if (timeout <= 0) throw new CnbApiError(408, "CNB resolution deadline exceeded");
    let response: Response;
    try {
      response = await this.fetcher(API + pathname, {
        method,
        headers: {Authorization: "Bearer " + this.token, Accept: "application/vnd.cnb.api+json",
          ...(body ? {"Content-Type":"application/json"} : {})},
        body: body ? JSON.stringify(body) : undefined,
        redirect: "error",
        signal: AbortSignal.timeout(timeout),
      });
    } catch {
      throw new CnbApiError(0, method === "POST"
        ? "CNB start result unknown; no retry was sent. Check workspace status before retrying."
        : "CNB read request failed");
    }
    if (!response.ok) throw new CnbApiError(response.status, "CNB API HTTP " + response.status);
    let data: unknown;
    try { data = await response.json(); } catch { throw new CnbApiError(502, "CNB response was not JSON"); }
    if (!data || typeof data !== "object" || Array.isArray(data)) throw new CnbApiError(502, "Invalid CNB response");
    return data as Record<string, unknown>;
  }

  async list(c: CnbWorkspaceConfig, deadline: number): Promise<Workspace[]> {
    const rows: Workspace[] = [];
    for(let page=1;page<=100;page++) {
      const params = new URLSearchParams({slug:c.repo,branch:c.branch,page:String(page),page_size:"100"});
      const data = await this.request("GET", "/workspace/list?" + params, deadline);
      if (!Array.isArray(data.list) || data.list.some(r=>!r || typeof r!=="object")) throw new CnbApiError(502,"Invalid CNB workspace list");
      rows.push(...data.list.filter((r:Workspace)=>r.slug===c.repo && r.branch===c.branch));
      if (!data.hasMore) return rows;
      if (!data.list.length) throw new CnbApiError(502,"Invalid CNB pagination");
    }
    throw new CnbApiError(502,"CNB workspace list exceeded page limit");
  }

  async start(c:CnbWorkspaceConfig, deadline:number):Promise<{sn?:string}> {
    const repo = c.repo.split("/").map(encodeURIComponent).join("/");
    const data = await this.request("POST", "/" + repo + "/-/workspace/start", deadline, {branch:c.branch});
    return {sn:typeof data.sn==="string" && data.sn ? data.sn : undefined};
  }

  async detail(c:CnbWorkspaceConfig,sn:string,deadline:number):Promise<Detail> {
    const repo = c.repo.split("/").map(encodeURIComponent).join("/");
    return await this.request("GET","/"+repo+"/-/workspace/detail/"+encodeURIComponent(sn),deadline) as Detail;
  }
}

export function parseCnbEndpoint(detail: Detail): SshEndpoint | undefined {
  // Official observed form: ssh opaque-user@cnb.space. Also support a simple -p port.
  // Never evaluate a returned command or arbitrary CLI flags locally.
  const value = detail.ssh?.trim() || (detail.remoteSsh ? "ssh "+detail.remoteSsh.trim() : "");
  if (!value) return undefined;
  const m = /^ssh\s+(?:-p\s+(\d{1,5})\s+)?([A-Za-z0-9_.-]+)@([A-Za-z0-9.-]+)(?:\s+-p\s+(\d{1,5}))?$/.exec(value);
  if (!m || (m[1] && m[4])) throw new ToolError("SSH_CONNECTION_FAILED","Unsupported CNB SSH address format; no command executed",false);
  const host=m[3].toLowerCase(), port=Number(m[1] || m[4] || 22);
  if (!(host==="cnb.space" || host.endsWith(".cnb.space") || host==="cnb.cool" || host.endsWith(".cnb.cool"))
      || host.includes("..") || !Number.isInteger(port) || port<1 || port>65535) {
    throw new ToolError("SSH_CONNECTION_FAILED","Untrusted CNB SSH endpoint",false);
  }
  if (detail.remoteSsh && detail.remoteSsh.trim() !== m[2]+"@"+m[3] && !m[1] && !m[4]) {
    throw new ToolError("SSH_CONNECTION_FAILED","CNB SSH address mismatch",false);
  }
  return {host,port,username:m[2]};
}

// Reuse the controller's verified known_hosts (including OpenSSH hashed entries).
// No trust-on-first-use and no disabling host verification.
export async function knownHostVerifier(endpoint:SshEndpoint,file?:string):Promise<(key:Buffer)=>boolean> {
  const host = endpoint.port === 22 ? endpoint.host : "["+endpoint.host+"]:"+endpoint.port;
  let stdout: string;
  try {
    const result = await exec("ssh-keygen", ["-F",host,"-f",file || path.join(homedir(),".ssh","known_hosts")],
      {timeout:5000,windowsHide:true,maxBuffer:1024*1024});
    stdout = result.stdout;
  } catch {
    throw new ToolError("SSH_CONNECTION_FAILED","CNB SSH host key not trusted. Verify the gateway fingerprint in OpenSSH known_hosts first.",false);
  }
  const pins = new Set<string>();
  const revoked = new Set<string>();
  for (const line of stdout.split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/);
    if (!parts[0] || parts[0].startsWith("#")) continue;
    if(parts[0]==="@revoked" && parts.length>=4){revoked.add(createHash("sha256").update(Buffer.from(parts[3],"base64")).digest("hex"));continue;}
    if(parts[0].startsWith("@") || parts.length<3) continue;
    pins.add(createHash("sha256").update(Buffer.from(parts[2],"base64")).digest("hex"));
  }
  for(const pin of revoked)pins.delete(pin);
  if (!pins.size) throw new ToolError("SSH_CONNECTION_FAILED","No trusted raw CNB host key in known_hosts",false);
  return key => pins.has(createHash("sha256").update(key).digest("hex"));
}

type Api = Pick<CnbApi,"list"|"start"|"detail">;
type Hooks = {wait?:(ms:number)=>Promise<void>; now?:()=>number};
function retryableRead(e:unknown):boolean {
  return e instanceof CnbApiError && (e.status===0 || e.status===404 || e.status===409 || e.status===429 || e.status>=500);
}
export function retryableHandshake(e:unknown):boolean {
  return e instanceof ToolError && (e.code==="SSH_CONNECTION_TIMEOUT" || (e.code==="SSH_CONNECTION_FAILED" &&
    /ECONNREFUSED|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|timed out|connection (?:closed|lost)|socket hang up|handshake timeout/i.test(e.message)
    && !/authentication|host key|host verification/i.test(e.message)));
}

// One POST at most per resolution. The surrounding SSH manager single-flights this by target.
export async function resolveCnbAndConnect(
  c:CnbWorkspaceConfig, api:Api, connect:(endpoint:SshEndpoint,remainingMs:number)=>Promise<void>,
  allowWake:boolean, hooks:Hooks={}
):Promise<void> {
  const now = hooks.now || Date.now, wait=hooks.wait || sleep;
  const deadline=now()+c.wakeTimeoutMs;
  let requested=false, selectedSn:string|undefined;
  let seenActive=false;
  while(now()<deadline) {
    let workspace: Workspace | undefined;
    try {
      const list=await api.list(c,deadline);
      const active=list.filter(r=>r.status!=="closed");
      if (selectedSn) workspace=active.find(r=>r.sn===selectedSn);
      else {
        if (active.length>1) throw new ToolError("SSH_CONNECTION_FAILED","Multiple active CNB environments match; refuse ambiguous connection",false);
        workspace=active[0];
      }
      if (workspace) {
        seenActive=true;
        if (workspace.sn) selectedSn=workspace.sn;
      } else if (!requested && !seenActive) {
        if (!allowWake || !c.autoWake) throw new ToolError("SSH_CONNECTION_FAILED","CNB workspace is stopped; autoWake is disabled for this operation",false);
        // Set before sending: ambiguous POST results are never retried automatically.
        requested=true;
        // Keep mutation outside the retryable read catch below.
      }
    } catch (e) {
      if (!retryableRead(e)) throw e;
      await wait(Math.min(2000,Math.max(0,deadline-now())));
      continue;
    }
    if (requested && !seenActive && !selectedSn && !workspace) {
      // POST exactly once even if the response has no SN and the environment is not visible yet.
      const result=await api.start(c,deadline);
      selectedSn=result.sn;
      seenActive=true;
    }
    if (workspace?.status==="running" && workspace.sn) {
      let endpoint:SshEndpoint|undefined;
      try {endpoint=parseCnbEndpoint(await api.detail(c,workspace.sn,deadline));}
      catch(e){if(!retryableRead(e))throw e;}
      if(endpoint) {
        try {await connect(endpoint,Math.max(1,deadline-now()));return;}
        catch(e){if(!retryableHandshake(e))throw e;}
      }
    }
    await wait(Math.min(2000,Math.max(0,deadline-now())));
  }
  throw new ToolError("SSH_CONNECTION_TIMEOUT","CNB environment did not become SSH-ready before wakeTimeoutMs; no command was sent",true);
}
