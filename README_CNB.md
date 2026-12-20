# CNB auto-wake extension

Based on classfang/ssh-mcp-server v1.11.0 (ISC, upstream commit ff97574651f6e1efe938797ba29f526c499c36a3).
The upstream SSH2 connection pool, command policies, SFTP and background jobs are retained.

## Start

```powershell
npm ci
npm run build
# copy cnb.example.json to cnb.local.json, edit repo/branch/privateKey
# provide CNB_TOKEN or CNB_ACCESS_TOKEN using your secret store, not the JSON file
node build/index.js --config-file cnb.local.json
```

For the PC2 sibling CNB Manager, set CNB_MANAGER_DIR to its trusted local directory.
The extension reads its existing Windows Credential Manager through its Python virtual environment.
The CNB Manager web server does not need to be running. The helper returns a token only to the local process.
`start-cnb.ps1` defaults to that sibling directory; launch it as an MCP stdio process.
No CNB agent needs to be installed. CNB custom images must contain a working SSH server.

## Config and tools

CNB config coexists with ordinary static SSH entries. Example: cnb.example.json.
Use the full repository slug, branch, a privateKey or SSH agent and explicitly enable autoWake.
The existing known_hosts is mandatory: verify the CNB SSH gateway key using an independent trusted source before
adding it to known_hosts. Hashed OpenSSH entries are supported, optional cnb.knownHostsFile overrides the path.
No passwords, arbitrary proxy commands or shell mode on CNB targets. The API token is never part of a JSON config.

- list-servers: configured connections, no wake.
- cnb-status: live read-only state, no wake.
- cnb-wake: explicitly wait for SSH readiness; start only if autoWake is true.
- execute-command, job-start, upload/download/read-file/write-file: resolve and wake the configured target on demand.
- job-status/job-list/job-kill: never start a stopped environment. Jobs only survive SSH disconnect, not CNB container reclamation.
- --pre-connect: skips CNB connections. The server itself never boots a cloud environment.
- Bound wakeTimeoutMs (default 120s); use a client timeout long enough for startup.
- No automatic stop, no repeating a start POST on ambiguous results, no replay of an executed command.
- Same target requests share a single connection attempt inside one MCP process; use one long-lived server for multiple agents.
  Separate independent MCP processes may race, so they are not a distributed lock. The official start API reuses an existing workspace.
- Direct SSH is supported for the observed cnb.space gateway. Special SSH commands, non-CNB hosts, unknown host keys, multiple active environments, and unsupported gateway auth fail closed.
- Default stdio; CNB HTTP mode requires a loopback host and bearer token. No public exposure.

See upstream README for command and transfer behavior. Example MCP tool arguments:
```json
{"connectionName":"cnb-current","cmdString":"pwd","directory":"/workspace"}
```

## Test

```powershell
npm run build
node --test test/cnb-workspace.test.js
```

Tests use fake CNB API results and mocked connection attempts. They do not start or stop actual workspaces.
