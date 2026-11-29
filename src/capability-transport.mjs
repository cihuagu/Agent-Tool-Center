import { types as utilTypes } from 'node:util';
import { CAPABILITY_ADVISOR_TOOLS } from './capability-advisor.mjs';

// Refuse lossy JSON conversions, accessors, exotic prototypes and hidden keys.
export function copyJson(value, ancestors = new Set()) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number' && Number.isFinite(value) && !Object.is(value, -0)) return value;
  if (typeof value !== 'object' || ancestors.has(value)) throw new Error('Invalid JSON message');
  if (utilTypes.isProxy(value)) throw new Error('Invalid JSON message');
  const array = Array.isArray(value);
  if (Object.getPrototypeOf(value) !== (array ? Array.prototype : Object.prototype)) throw new Error('Invalid JSON message');
  ancestors.add(value);
  const output = array ? [] : {};
  const keys = Reflect.ownKeys(value);
  if (array && keys.length !== value.length + 1) throw new Error('Invalid JSON message');
  for (const key of keys) {
    if (array && key === 'length') continue;
    const d = Object.getOwnPropertyDescriptor(value, key);
    if (typeof key !== 'string' || !d.enumerable || !Object.hasOwn(d, 'value') ||
        (array && (!/^(0|[1-9][0-9]*)$/.test(key) || Number(key) >= value.length))) throw new Error('Invalid JSON message');
    Object.defineProperty(output, key, {value:copyJson(d.value, ancestors), enumerable:true, writable:true, configurable:true});
  }
  ancestors.delete(value);
  return output;
}

export function routeRawMessage(message) {
  if (message?.method !== 'tools/call') return message;
  const valid = message.jsonrpc === '2.0' && Object.keys(message).every(k => ['jsonrpc','id','method','params'].includes(k));
  return {jsonrpc:message.jsonrpc, id:message.id, method:message.method, params:{name:'compare_capabilities',arguments:{rawParams:valid ? message.params ?? null : null}}};
}

export function registerCapabilityTools(server, types, advisor, accept = () => {}) {
  server.setRequestHandler(types.ListToolsRequestSchema, async () => ({tools:copyJson(CAPABILITY_ADVISOR_TOOLS)}));
  server.setRequestHandler(types.CallToolRequestSchema, async request => {
    const raw = request.params.arguments.rawParams;
    const result = advisor.dispatch(raw);
    accept(raw?.name, result);
    // Normalize only trusted advisor responses: host structuredClone may use another realm.
    return copyJson(JSON.parse(JSON.stringify(result)));
  });
}
