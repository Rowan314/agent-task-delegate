import { createInterface } from 'node:readline';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { openLedger } from '../lib/ledger/store.mjs';
import { startHeadless, alive } from '../lib/executors/codex/headless.mjs';
import { createCodex } from '../lib/executors/codex/session.mjs';
import { sendPush } from '../lib/notify/push.mjs';
import { createDelegation } from '../lib/service/delegation.mjs';
import { executionPolicy } from '../lib/service/execution-mode.mjs';
import { createIdentity } from '../lib/service/identity.mjs';
import { toolsForHost, validateArgs } from '../lib/service/tools.mjs';
import { agyLeadInstructions } from '../lib/core/agy-lead.mjs';

const env = process.env;
const stateDir = env.AGENT_TASK_DELEGATE_STATE_DIR ?? join(homedir(), '.local/share/agent-task-delegate');
const policy = executionPolicy(stateDir);
const ledger = openLedger(join(stateDir, 'tasks.sqlite'));
const codex = createCodex({ stateDir });
const identity = createIdentity(env, stateDir);
const stop = new AbortController();
const owners = new Map();
const exposedTools = toolsForHost(env.AGENT_TASK_DELEGATE_HOST);
const versions = new Set(['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25']);
const write = data => new Promise((resolve, reject) => {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...data }) + '\n', error => error ? reject(error) : resolve());
});
const service = createDelegation({
  ledger, codex, env, signal: stop.signal,
  headless: { start: id => startHeadless(stateDir, id), alive }, ...policy,
  sendPush: task => sendPush(task, { codex, env, stateDir, notify: (method, params) => write({ method, params }) }),
});

async function dispatch(message) {
  const params = message.params ?? {};
  switch (message.method) {
    case 'initialize':
      return {
        protocolVersion: versions.has(params.protocolVersion) ? params.protocolVersion : '2025-11-25',
        serverInfo: { name: 'agent-task-delegate', version: '0.1.0' },
        capabilities: { tools: {}, ...(identity.channel ? { experimental: { 'claude/channel': {} } } : {}) },
        instructions: env.AGENT_TASK_DELEGATE_AGY_LEADER === '1' ? agyLeadInstructions :
          '已获授权的任务可由非 Codex 宿主委派给 Codex。派单后结束本轮，收到回传后用 get_result 读取结果。Codex 执行会话使用 next_task 和 report_result。',
      };
    case 'ping': return {};
    case 'tools/list': return { tools: exposedTools };
    case 'tools/call': {
      try {
        if (!exposedTools.some(tool => tool.name === params.name)) throw new Error('当前宿主未开放此委派工具');
        const args = params.arguments ?? {};
        validateArgs(params.name, args);
        const caller = identity.resolve(params._meta, params.name, args);
        if (caller.reply && caller.reply !== 'cindy') owners.set(caller.owner, caller.reply);
        const value = await service[params.name](args, caller);
        return { content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value };
      } catch (error) {
        return { isError: true, content: [{ type: 'text', text: error.message }] };
      }
    }
    default: throw new Error('Method not found');
  }
}

const reader = createInterface({ input: process.stdin, crlfDelay: Infinity });
let running;
const interval = setInterval(() => {
  if (running) return;
  running = service.tick(owners).finally(() => { running = undefined; });
}, 750);
const requests = new Set();
reader.on('line', line => {
  let message;
  try { message = JSON.parse(line); } catch {
    void write({ id: null, error: { code: -32700, message: 'Parse error' } }).catch(() => reader.close());
    return;
  }
  if (!message || typeof message !== 'object' || !Object.hasOwn(message, 'id')) return;
  const request = dispatch(message).then(
    result => write({ id: message.id, result }),
    () => write({ id: message.id, error: { code: -32601, message: 'Method not found' } }),
  ).catch(() => reader.close()).finally(() => requests.delete(request));
  requests.add(request);
});
reader.on('close', async () => {
  stop.abort();
  clearInterval(interval);
  await Promise.allSettled([...requests, running, service.drain()]);
  ledger.close();
});
process.stdout.on('error', () => reader.close());
