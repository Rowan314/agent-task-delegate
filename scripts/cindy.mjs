import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { openLedger } from '../lib/ledger/store.mjs';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { existsSync, realpathSync } from 'node:fs';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(import.meta.url);
const terminal = new Set(['done', 'blocked', 'failed']);
const taskId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

export function cindyClientId(origin) {
  if (typeof origin !== 'string' || !origin.trim() || origin.length > 256 ||
      /[\u0000-\u001f]/.test(origin)) throw new Error('需要有效的 Cindy 原会话 ID');
  const hex = createHash('sha256').update('agent-task-delegate:cindy:').update(origin).digest('hex').slice(0, 32);
  return hex.replace(/^(........)(....)(....)(....)(............)$/, '$1-$2-$3-$4-$5');
}

export function relaySchedule(origin) {
  const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
  const node = (process.env.PATH ?? '').split(delimiter).filter(isAbsolute)
    .map(directory => join(directory, 'node'))
    .find(candidate => existsSync(candidate) && realpathSync(candidate) === process.execPath) ?? process.execPath;
  return {
    name: `Codex 委派回报 · ${cindyClientId(origin)}`,
    targetSessionId: origin,
    workingDir: dirname(dirname(script)),
    executionMode: 'script',
    scriptConfig: {
      command: [node, fileURLToPath(new URL('cindy-relay.mjs', import.meta.url))].map(quote).join(' '),
      capabilities: ['sessions.dispatch'],
      timeoutMs: 60000,
    },
    cronExpr: '* * * * *',
    timezone: 'UTC',
    recurring: true,
    agentKind: 'codex',
    kind: 'cron',
    useWorktree: false,
    notify: { desktop: false, feishu: false },
  };
}

async function withMcp(fn, origin) {
  const env = { ...process.env };
  delete env.AGENT_TASK_DELEGATE_HOST;
  if (origin) {
    env.AGENT_TASK_DELEGATE_HOST = 'cindy';
    env.AGENT_TASK_DELEGATE_CLIENT_ID = cindyClientId(origin);
  }
  const child = spawn(process.execPath, [fileURLToPath(new URL('mcp.mjs', import.meta.url))], {
    env, stdio: ['pipe', 'pipe', 'inherit'],
  });
  const closed = once(child, 'close');
  let pending;
  let id = 0;
  const reader = createInterface({ input: child.stdout });
  reader.on('line', line => {
    try {
      const reply = JSON.parse(line);
      if (reply.id === id) pending?.resolve(reply);
    } catch {
      pending?.reject(new Error('任务服务返回了无效 JSON'));
    }
  });
  child.on('error', error => pending?.reject(error));
  child.stdin.on('error', error => pending?.reject(error));
  child.on('close', () => pending?.reject(new Error('任务服务已退出')));
  async function request(method, params) {
    const reply = await new Promise((resolve, reject) => {
      pending = { resolve, reject };
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) + '\n');
    });
    pending = null;
    if (reply.error || reply.result?.isError) {
      throw new Error(reply.error?.message ?? reply.result.content[0].text);
    }
    return reply.result;
  }
  const deadline = setTimeout(() => child.kill(), 30 * 60 * 1000);
  try {
    await request('initialize', {
      protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'cindy-task-delegate', version: '1' },
    });
    child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
    return await fn(async (name, args) => (await request('tools/call', { name, arguments: args })).structuredContent);
  } finally {
    clearTimeout(deadline);
    child.stdin.end();
    await closed.catch(() => {});
  }
}

export function resultReport(task) {
  return {
    task_id: task.id, thread_id: task.thread_id, mode: task.mode, status: task.status,
    summary: task.result?.summary ?? task.wake_error ?? '仍在等待 Codex 结果，可用同一任务 ID 继续查询。',
    files: task.result?.files ?? [],
    verification: task.result?.verification ?? [],
  };
}

async function main([command, argument, existingTask]) {
  if (command === 'follow' && taskId.test(existingTask ?? '')) {
    const owner = `mcp:${cindyClientId(argument)}`;
    const stateDir = process.env.AGENT_TASK_DELEGATE_STATE_DIR ?? join(homedir(), '.local/share/agent-task-delegate');
    const ledger = openLedger(join(stateDir, 'tasks.sqlite'));
    try {
      ledger.followForCindy(existingTask, owner);
      return { task_id: existingTask, targetSessionId: argument };
    } finally {
      ledger.close();
    }
  }
  if (command === 'setup') return relaySchedule(argument);
  if (command === 'delegate') {
    let input = '';
    for await (const chunk of process.stdin) input += chunk;
    const { cindy_session_id, ...task } = JSON.parse(input);
    const record = await withMcp(call => call('delegate_task', { request_id: randomUUID(), ...task }), cindy_session_id);
    return { task: record };
  }
  if ((command === 'wait' || command === 'get') && taskId.test(argument ?? '')) {
    const end = Date.now() + 29 * 60 * 1000;
    return withMcp(async call => {
      let record = await call('get_result', { task_id: argument });
      while (command === 'wait' && !terminal.has(record.status) && Date.now() < end) {
        record = await call('wait_result', { task_id: argument, timeout_ms: Math.max(0, Math.min(45000, end - Date.now())) });
      }
      return resultReport(record);
    });
  }
  throw new Error('用法：cindy.mjs setup <原会话 ID> | delegate（stdin JSON） | follow <原会话 ID> <任务 ID> | wait <任务 ID> | get <任务 ID>');
}

if (process.argv[1] === script) {
  try {
    console.log(JSON.stringify(await main(process.argv.slice(2)), null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
