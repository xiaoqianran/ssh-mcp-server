import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { SSHConnectionManager } from "../services/ssh-connection-manager.js";
import { toToolError } from "../utils/tool-error.js";

export function registerCnbTools(server:McpServer):void {
  const manager=SSHConnectionManager.getInstance();
  if(!manager.hasCnbTargets())return;
  const schema={connectionName:z.string().describe("An explicitly configured CNB connection name")};
  for(const operation of ["status","wake"] as const){
    server.registerTool("cnb-"+operation,{
      description:operation==="status"?"Read CNB workspace status without starting it":"Wait for the configured CNB workspace to become SSH-ready; start it only when autoWake is enabled",
      inputSchema:schema,
    },async ({connectionName})=>{
      try{
        if(!manager.isCnbTarget(connectionName))throw new Error("Unknown CNB target");
        if(operation==="wake")await manager.connect(connectionName,true);
        const result=operation==="wake"?{sshConnected:true}:await manager.cnbStatus(connectionName);
        return {content:[{type:"text" as const,text:JSON.stringify(result)}]};
      }catch(error){
        const e=toToolError(error,"SSH_CONNECTION_FAILED");
        return {isError:true,content:[{type:"text" as const,text:JSON.stringify({code:e.code,message:e.message,retriable:e.retriable})}]};
      }
    });
  }
}
