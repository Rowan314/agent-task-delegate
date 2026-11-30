import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { readdirSync, unlinkSync } from 'node:fs';
import { readBoundedJson, writePrivateJsonAtomic } from './state-dir.mjs';

const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
const fresh = 120000;
const routeLifetime = 12 * 3600000;
const toolNames = new Set(['delegate_task', 'wait_result', 'get_result', 'list_tasks']);
const canonical = value => {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object')
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  return value;
};
const digest = (name, args) => createHash('sha256').update(JSON.stringify([name, canonical(args)])).digest('hex');

function object(value) {
  if (typeof value === 'string') try { value = JSON.parse(value); } catch { return null; }
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

export function unwrapHookCall(tool) {
  const name = tool?.name;
  if (typeof name !== 'string') return null;
  const args = object(tool.args);
  if (!args) return null;
  if (name === 'call_mcp_tool' || name === 'mcp_tool') {
    const server = args.ServerName ?? args.serverName ?? args.server_name;
    const inner = args.ToolName ?? args.toolName ?? args.tool_name;
    const payload = object(args.Arguments ?? args.arguments ?? args.args);
    if (!/^(?:agent-task-delegate[._/-])?agent_task_delegate$/.test(server ?? '') ||
        !toolNames.has(inner) || !payload) return null;
    return { name: inner, args: payload };
  }
  const direct = /^(?:mcp(?:__|_)agent-task-delegate(?:__|_))?(?:mcp(?:__|_))?agent_task_delegate(?:__|_)(\w+)$/.exec(name);
  return toolNames.has(direct?.[1]) ? { name: direct[1], args } : null;
}

export function recordContext(stateDir, payload, env) {
  const call = unwrapHookCall(payload.toolCall);
  const supplied = payload.conversationId ?? env.ANTIGRAVITY_CONVERSATION_ID;
  if (!call || !uuid.test(supplied ?? '')) return;
  const id = supplied.toLowerCase();
  const now = Date.now();
  const dir = join(stateDir, 'antigravity-calls');
  const routes = join(stateDir, 'antigravity-routes');
  // The route is short-lived transport state, separate from the task ledger.
  for (const [folder, ttl] of [[dir, fresh], [routes, routeLifetime]]) {
    let files = [];
    try { files = readdirSync(folder); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    for (const file of files.filter(f => f.endsWith('.json'))) {
      const path = join(folder, file);
      const record = readBoundedJson(path, 16384);
      if (record && now - record.created > ttl) {
        try { unlinkSync(path); } catch (error) { if (error.code !== 'ENOENT') throw error; }
      }
    }
  }
  const address = env.ANTIGRAVITY_LS_ADDRESS;
  const token = env.ANTIGRAVITY_CSRF_TOKEN;
  if (address && token) writePrivateJsonAtomic(join(routes, `${id}.json`), { address, token, created: now });
  writePrivateJsonAtomic(join(dir, `${digest(call.name, call.args)}-${id}.json`), { id, created: now });
}

export function antigravityCaller(stateDir, name, args) {
  const prefix = `${digest(name, args)}-`;
  const dir = join(stateDir, 'antigravity-calls');
  let candidates;
  try { candidates = readdirSync(dir); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  const matches = candidates.filter(file => file.startsWith(prefix)).map(file => {
    const path = join(dir, file);
    return { path, value: readBoundedJson(path, 16384) };
  }).filter(({ value }) => value && Date.now() - value.created <= fresh);
  if (matches.length > 1) throw new Error('多个 Antigravity 会话同时调用同一任务，请稍后重试');
  if (!matches.length) return null;
  const [{ path, value }] = matches;
  try { unlinkSync(path); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  return value.id;
}

export function antigravityRoute(stateDir, id) {
  if (!uuid.test(id)) return null;
  const route = readBoundedJson(join(stateDir, 'antigravity-routes', `${id}.json`), 16384);
  return route && Date.now() - route.created <= routeLifetime ? route : null;
}
