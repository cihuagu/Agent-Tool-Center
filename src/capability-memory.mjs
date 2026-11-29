import { Client } from '@modelcontextprotocol/sdk-v1/client/index.js';
import { Server } from '@modelcontextprotocol/sdk-v1/server/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk-v1/inMemory.js';
import * as types from '@modelcontextprotocol/sdk-v1/types.js';
import { createCapabilityAdvisor, CAPABILITY_SERVER_INSTRUCTIONS } from './capability-advisor.mjs';
import { copyJson, routeRawMessage, registerCapabilityTools } from './capability-transport.mjs';

export async function createInMemoryConnection({ showStatusWindow = async () => ({shown:false}), accept } = {}) {
  let advisor, client, server, transport, serverTransport;
  let closing;
  const close = () => closing ??= Promise.resolve().then(async () => {
    const resources = [advisor, client, server, transport, serverTransport].filter(Boolean);
    const results = await Promise.allSettled(resources.map(resource =>
      Promise.resolve().then(() => resource.close())));
    return { cleanupFailed: results.some(result => result.status === 'rejected' || result.value?.cleanupFailed === true) };
  });
  try {
    advisor = createCapabilityAdvisor();
    client = new Client({name:'agent-tool-center-desktop-chat',version:'0.1.0'}, {capabilities:{}});
    server = new Server({name:'agent-tool-center-capability-advisor',version:'0.1.0'}, {capabilities:{tools:{}},instructions:CAPABILITY_SERVER_INSTRUCTIONS});
    [transport, serverTransport] = InMemoryTransport.createLinkedPair();
    // Both directions cross a strict, synchronous JSON copy boundary before delivery.
    for (const endpoint of [transport, serverTransport]) {
      const send = endpoint.send.bind(endpoint);
      endpoint.send = async message => send(copyJson(message));
    }
    registerCapabilityTools(server, types, advisor, (name, result) => {
      try { accept?.(name, result); } catch { /* display only */ }
    });
    server.fallbackRequestHandler = async (request, extra) => {
      if(request.method !== 'atc/status-window/show') throw new types.McpError(types.ErrorCode.MethodNotFound,'Unsupported request');
      if(request.jsonrpc !== '2.0' || Object.keys(request).some(k=>!['jsonrpc','id','method','params'].includes(k)) ||
        !request.params || Array.isArray(request.params) || Object.keys(request.params).length) throw new types.McpError(types.ErrorCode.InvalidParams,'Invalid window request');
      return showStatusWindow(extra.signal);
    };
    await server.connect(serverTransport);
    const receive=serverTransport.onmessage;
    serverTransport.onmessage=(message,extra)=>receive(routeRawMessage(message),extra);
    return {client,transport,close,ResultSchema:types.ResultSchema};
  } catch(error) {await close(); throw error;}
}
