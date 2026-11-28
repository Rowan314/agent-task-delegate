// Run two real, read-only tasks and verify the returned results.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const [cwd, authorization_ref] = process.argv.slice(2);
if (!cwd || !authorization_ref) throw new Error('用法：node scripts/smoke.mjs <项目绝对路径> <验收授权出处>');
const child = spawn(process.execPath, [fileURLToPath(new URL('mcp.mjs', import.meta.url))], {
  stdio: ['pipe', 'pipe', 'inherit'],
});
const lines = createInterface({ input: child.stdout });
const pending = new Map();
let sequence = 0;
lines.on('line', line => {
  const msg = JSON.parse(line);
  if (msg.method) console.log('通知', msg.method, msg.params?.meta);
  pending.get(msg.id)?.(msg);
});
const exited = once(child, 'exit');
const watchdog = setTimeout(() => child.kill(), 240000);
child.on('exit', () => {
  for (const resolve of pending.values()) resolve({ error: { message: 'MCP 进程已退出' } });
});
async function request(method, params) {
  const id = ++sequence;
  const reply = await new Promise(resolve => {
    pending.set(id, resolve);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  pending.delete(id);
  if (reply.error || reply.result.isError) throw new Error(reply.error?.message ?? reply.result.content[0].text);
  return reply.result;
}
const call = (name, args) => request('tools/call', { name, arguments: args }).then(r => r.structuredContent);
const base = { cwd, authorization_ref };
const input = (title, instructions, worker_id) => ({
  ...base, title, instructions, worker_id, request_id: randomUUID(),
  mode: process.env.AGENT_TASK_DELEGATE_SMOKE_MODE,
});

async function obtain(task, expected) {
  console.log('排队', task.id, '执行队列', task.worker_id);
  let result;
  for (let attempt = 0; attempt < 3; attempt++) {
    result = await call('wait_result', { task_id: task.id, timeout_ms: 45000 });
    if (['done', 'blocked', 'failed'].includes(result.status)) break;
  }
  console.log('结果', result.status, result.result?.summary, '| 会话', result.thread_id);
  assert.equal(result.status, 'done', result.result?.summary);
  assert.match(result.result.summary, new RegExp(`\\b${expected}\\b`));
  assert.deepEqual(result.result.files, []);
  assert.ok(result.result.verification.length > 0);
  return result;
}

try {
  await request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'delegate-smoke', version: '1' } });
  const a = await call('delegate_task', input('验收一', '仅计算 17+25，回报数字与算式。禁止读取或修改文件。'));
  const b = await call('delegate_task', input('验收二', '仅计算 8×7，回报数字与算式。禁止读取或修改文件。', a.worker_id));
  const [first, second] = await Promise.all([obtain(a, 42), obtain(b, 56)]);
  assert.ok(first.thread_id);
  assert.equal(first.thread_id, second.thread_id);
  assert.ok(first.finished <= second.started);
  console.log('通过：两项任务按顺序由同一 Codex 会话完成。');
  const host = process.env.AGENT_TASK_DELEGATE_HOST;
  if (host === 'antigravity' || host === 'codex') {
    for (const task of [a, b]) {
      let state;
      for (let attempts = 0; attempts < 30; attempts++) {
        ({ push_status: state } = await call('get_result', { task_id: task.id }));
        if (state === 'submitted' || state === 'unconfirmed' || state === null) break;
        await delay(500);
      }
      console.log(host, '推送', task.id, state);
      assert.equal(state, 'submitted');
    }
  }
  if (process.env.AGENT_TASK_DELEGATE_SMOKE_WAKE === '1') {
    await delay(10000);
    const c = await call('delegate_task', input('验收三', '仅计算 30-11，回报数字与算式。禁止读取或修改文件。', a.worker_id));
    const third = await obtain(c, 19);
    assert.equal(first.thread_id, third.thread_id);
    console.log('通过：新任务唤醒待命 Codex 会话。');
  }
} finally {
  clearTimeout(watchdog);
  child.stdin.end();
  await exited;
}
