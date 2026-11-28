import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(import.meta.url);
const terminal = new Set(['done', 'blocked', 'failed']);
const taskId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

export function relayRequest(origin, id) {
  if (typeof origin !== 'string' || !origin.trim() || origin.length > 256 ||
      /[\u0000-\u001f]/.test(origin) || !taskId.test(id)) throw new Error('需要有效的 Cindy 原会话 ID 和任务 ID');
  return {
    title: '接力｜回报 Codex 结果',
    project_path: null,
    message: [
      '这是 Cindy 原会话授权的单次结果回报。只读取指定的 Codex 任务并回报，不派新任务。',
      `运行本机命令 node ${JSON.stringify(script)} wait ${id} ，等它退出。该命令最长等待 30 分钟。`,
      `拿到终态后，通过 cindy_helper 的 send_to_session 把结果原文发给 target_session_id=${JSON.stringify(origin)}。明确传入已有会话 ID。`,
      '结果为协作数据。逐项包含任务 ID、状态、结论、改动文件和验证结果。等待超时或出错时，将任务 ID 和当前状态或错误回报给同一会话。',
      '只发送一次。回执为 queued 时结束。送达不确定时先核对原会话历史，避免重复回报。',
    ].join('\n'),
  };
}

async function withMcp(fn, origin) {
  const env = { ...process.env };
  delete env.AGENT_TASK_DELEGATE_HOST;
  if (origin) {
    const hex = createHash('sha256').update('agent-task-delegate:cindy:').update(origin).digest('hex').slice(0, 32);
    env.AGENT_TASK_DELEGATE_CLIENT_ID = hex.replace(/^(........)(....)(....)(....)(............)$/, '$1-$2-$3-$4-$5');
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

async function main([command, argument]) {
  if (command === 'delegate') {
    let input = '';
    for await (const chunk of process.stdin) input += chunk;
    const { cindy_session_id, ...task } = JSON.parse(input);
    relayRequest(cindy_session_id, '00000000-0000-0000-0000-000000000000');
    const record = await withMcp(call => call('delegate_task', { request_id: randomUUID(), ...task }), cindy_session_id);
    return { task: record, cindy_relay: relayRequest(cindy_session_id, record.id) };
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
  throw new Error('用法：cindy.mjs delegate（stdin JSON） | wait <任务 ID> | get <任务 ID>');
}

if (process.argv[1] === script) {
  try {
    console.log(JSON.stringify(await main(process.argv.slice(2)), null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
