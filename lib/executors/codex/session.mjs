import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { openDaemon, readDaemonThread, sendToDaemonThread, queueToCodexThread } from '../../transports/codex-daemon.mjs';
import { createCodexAppNativeThread, prepareCodexAppNativeDispatch } from '../../transports/codex-app-native.mjs';
import { markDeliveryUnknown } from '../../core/outcome.mjs';
import { findProject } from './project.mjs';

const MODEL = 'gpt-6.2-sol';
const EFFORT = 'high';
const STANDARD = 'default';
const MAX_TITLE_CHARS = 16;
const activeWriter = error => error.rpcCode === -32600 &&
  /^thread [a-f0-9-]+ already has an active writer$/i.test(error.rpcMessage ?? '');
const networkAccess = worker => Boolean(worker.network);
const sandboxMode = worker => worker.access === 'write' ? 'workspace-write' : 'read-only';

export function formatThreadName(title, workerId) {
  const prefix = String(workerId ?? '').slice(0, 8);
  const cleaned = String(title ?? '')
    .replace(/[｜|]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const brief = Array.from(cleaned).slice(0, MAX_TITLE_CHARS).join('').trim();
  return brief ? `委派｜${brief}｜${prefix}` : `委派｜${prefix}`;
}
export const sandboxConfig = worker => {
  const net = networkAccess(worker);
  return {
    ...(net ? { 'features.network_proxy': false } : {}),
    ...(worker.access === 'write' ? {
      'sandbox_workspace_write.writable_roots': [worker.cwd],
      'sandbox_workspace_write.exclude_tmpdir_env_var': true,
      'sandbox_workspace_write.exclude_slash_tmp': true,
      'sandbox_workspace_write.network_access': net,
    } : {}),
  };
};
export const sandboxPolicy = worker => worker.access === 'write' ? {
  type: 'workspaceWrite', writableRoots: [worker.cwd], networkAccess: networkAccess(worker),
  excludeTmpdirEnvVar: true, excludeSlashTmp: true,
} : { type: 'readOnly', networkAccess: networkAccess(worker) };

const settings = worker => ({
  cwd: worker.cwd, model: MODEL, serviceTier: STANDARD,
  config: {
    model_reasoning_effort: EFFORT,
    ...sandboxConfig(worker),
    'mcp_servers.agent-task-delegate.enabled_tools': ['next_task', 'report_result'],
    'mcp_servers.agent-task-delegate.tools.next_task.approval_mode': 'approve',
    'mcp_servers.agent-task-delegate.tools.report_result.approval_mode': 'approve',
  },
  sandbox: sandboxMode(worker), approvalPolicy: 'never',
});

function verifyThread(thread, worker) {
  if (!thread || thread.ephemeral !== false || thread.source !== 'vscode' ||
      realpathSync(thread.cwd) !== worker.cwd) throw new Error('无法核实 Codex App 会话来源或项目目录');
}

export function verifySettings(response, worker) {
  verifyThread(response.thread, worker);
  const expected = sandboxPolicy(worker);
  // Codex thread/start and thread/resume persist network_access only under sandbox_workspace_write;
  // read-only threads apply networkAccess per turn via turn/start sandboxPolicy.
  const expectedThreadNetwork = worker.access === 'write' ? expected.networkAccess : false;
  const sandbox = response.sandbox;
  if (response.model !== MODEL || response.reasoningEffort !== EFFORT ||
      ![null, STANDARD].includes(response.serviceTier) || response.approvalPolicy !== 'never' ||
      sandbox?.type !== expected.type || sandbox.networkAccess !== expectedThreadNetwork ||
      (worker.access === 'write' && (
        sandbox.writableRoots?.some(path => path !== worker.cwd) ||
        !sandbox.excludeTmpdirEnvVar || !sandbox.excludeSlashTmp)
      )) {
    throw new Error('无法核实 Codex 模型、推理档位、标准速度或沙箱');
  }
}

export function createCodex({ stateDir, home = process.env.AGENT_TASK_DELEGATE_CODEX_HOME ?? join(homedir(), '.codex') }) {
  const env = { CODEX_HOME: home };
  async function withDaemon(fn) {
    const conn = await openDaemon({ env, clientName: 'codex_vscode' });
    try { return await fn(conn); } finally { conn.close(); }
  }

  async function start(worker, title, bind) {
    const projectId = findProject(home, worker.cwd);
    let created = false;
    try {
      return await withDaemon(async conn => {
        const reply = await conn.request('thread/start', { ...settings(worker), ephemeral: false }, { mutating: true });
        // Persist the thread ID before any further RPC. A failed configuration check must never send task data.
        created = true;
        bind(reply.thread.id);
        verifySettings(reply, worker);
        await conn.request('thread/name/set', { threadId: reply.thread.id, name: formatThreadName(title, worker.id) }, { mutating: true });
        return reply.thread.id;
      });
    } catch (error) {
      if (created || ![-32601, -32602].includes(error.rpcCode)) throw error;
      if (error.rpcCode === -32602 && error.rpcData?.codexErrorInfo) throw error;
      return nativeStart(worker, projectId, bind);
    }
  }

  async function nativeStart(worker, projectId, bind) {
    const prepared = await prepareCodexAppNativeDispatch({ stateDir, projectId, env });
    const text = `<cross-session-message from-app="antigravity" from-id="${worker.id}" message-id="${worker.id}">
这是 Agent Task Delegate 的会话初始化。请回复“待命”，本轮不执行任务。
</cross-session-message>`;
    const created = await createCodexAppNativeThread(prepared, {
      text, messageId: worker.id, fromId: worker.id, deps: {
        openDaemon: options => openDaemon({ ...options, env: { ...options.env, ...env } }),
      }
    });
    bind(created.id);
    return created.id;
  }

  return {
    start,
    read: id => withDaemon(conn => readDaemonThread(conn, id, { includeTurns: true })),
    wake: (worker, title) => withDaemon(async conn => {
      const threadId = worker.thread_id;
      const thread = await readDaemonThread(conn, threadId);
      verifyThread(thread, worker);
      if (thread.status.type === 'active') return false;
      let response;
      try {
        response = await conn.request('thread/resume', {
          ...settings(worker), threadId,
        }, { mutating: true });
      } catch (error) {
        if (activeWriter(error)) return false;
        throw error;
      }
      verifySettings(response, worker);
      if (response.thread.status?.type === 'active') return false;
      await conn.request('thread/name/set', { threadId, name: formatThreadName(title, worker.id) }, { mutating: true });
      const started = await conn.request('turn/start', {
        threadId, model: MODEL, effort: EFFORT, serviceTier: STANDARD, approvalPolicy: 'never',
        sandboxPolicy: sandboxPolicy(worker),
        input: [{
          type: 'text',
          text: 'Agent Task Delegate 有待领取任务。现在调用 agent-task-delegate 的 next_task，按返回的协作要求执行。完成任务，或遇到授权不明、需要决策的新问题时，立即调用 report_result（done / blocked / failed）由系统自动回传原会话，再调用 next_task。队列为空时结束本轮。',
        }],
      }, { mutating: true });
      if (!started.turn?.id) throw markDeliveryUnknown(new Error('Codex 未返回任务启动回执'));
      return true;
    }),
    async notify(id, text) {
      try {
        return await withDaemon(async conn => {
          const current = await readDaemonThread(conn, id);
          if (current?.status.type === 'notLoaded') {
            await conn.request('thread/resume', { threadId: id }, { mutating: true });
          }
          return sendToDaemonThread(conn, { threadId: id, text, allowSteer: false });
        });
      } catch (error) {
        const canQueue = ['target_busy', 'route_unavailable'].includes(error.reason) || activeWriter(error);
        if (error.deliveryUnknown || !canQueue) throw error;
        return queueToCodexThread({ threadId: id, text, env });
      }
    }
  };
}
