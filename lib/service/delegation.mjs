import { realpathSync, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { agyLeadReply } from '../core/agy-lead.mjs';

const concise = (error, env) => {
  let text = String(error?.message ?? error);
  if (env.ANTIGRAVITY_CSRF_TOKEN) text = text.replaceAll(env.ANTIGRAVITY_CSRF_TOKEN, '[已隐藏]');
  return text.slice(0, 700);
};
const publicTask = ({ owner, reply, ...task }) => task;
const noResult = summary => ({ summary, files: [], verification: [] });

export function createDelegation({ ledger, codex, sendPush, env, signal, headless, defaultMode = 'app', requireApp = () => false }) {
  const inflight = new Set();
  function track(promise) {
    inflight.add(promise);
    promise.finally(() => inflight.delete(promise));
    return promise;
  }

  function currentWorker(identity) {
    const worker = identity.thread && ledger.workerForThread(identity.thread);
    if (!worker || worker.mode !== 'app') throw new Error('此工具仅供已绑定的 Codex 执行会话使用');
    return worker;
  }

  async function wake(workerId) {
    if (!ledger.beginWake(workerId)) return;
    let worker = ledger.worker(workerId);
    try {
      const title = ledger.peekQueued(workerId)?.title ?? '';
      if (!worker.thread_id) {
        await codex.start(worker, title, id => ledger.bind(workerId, id));
        worker = ledger.worker(workerId);
      }
      ledger.wakeOutcome(workerId, await codex.wake(worker, title) ? 'sent' : 'retry');
    } catch (error) {
      const detail = concise(error, env);
      const uncertain = error.deliveryUnknown ? 'Codex 投递回执不明，请核对会话后再派发。' : '';
      ledger.wakeOutcome(workerId, 'blocked', uncertain + detail);
      if (ledger.worker(workerId).wake_state === 'blocked') ledger.blockPending(workerId, uncertain + detail);
    }
  }

  async function watch(worker) {
    // A stopped process may have submitted a turn before it could save the receipt.
    // Preserve the bound thread and avoid repeating an unconfirmed submission.
    if (worker.wake_state === 'sending') {
      if (Date.now() - worker.wake_since > 120000) {
        const message = '上次启动回执不明，请检查 Codex 会话';
        if (ledger.settleWake(worker.id, worker.wake_since, 'blocked', message)) ledger.blockPending(worker.id, message);
      }
      return;
    }
    if (worker.thread_id) {
      const thread = await codex.read(worker.thread_id);
      if (thread?.status.type === 'active') return;
      const active = ledger.active(worker.id);
      if (active && thread?.turns?.at(-1)?.status !== 'inProgress' && Date.now() - active.started > 15000) {
        ledger.finish(active.id, worker.id, 'failed', noResult('Codex 已结束本轮，账本未收到任务回报。请检查执行会话。'));
      }
      if (worker.wake_state === 'sent') {
        if (Date.now() - worker.wake_since > 15000) {
          const message = 'Codex 未领取任务，请检查执行会话和 MCP 注册';
          if (ledger.settleWake(worker.id, worker.wake_since, 'blocked', message)) ledger.blockPending(worker.id, message);
        }
        return;
      }
    }
    await wake(worker.id);
  }

  async function push(task) {
    if (!ledger.pushState(task.id, 'pending', 'sending')) return;
    try {
      const received = await sendPush(task);
      ledger.pushState(task.id, 'sending', received === false ? 'pending' : 'submitted');
    } catch {
      ledger.pushState(task.id, 'sending', 'unconfirmed');
    }
  }

  return {
    async delegate_task(args, identity) {
      if (identity?.reply === 'codex' || identity?.owner?.startsWith('codex:')) {
        throw new Error('Codex 会话不向 Codex 委派任务，请直接执行');
      }
      if (!isAbsolute(args.cwd)) throw new Error('cwd 须为工作目录的绝对路径');
      const cwd = realpathSync(args.cwd);
      if (!statSync(cwd).isDirectory()) throw new Error('cwd 须为目录');
      const appRequired = requireApp(cwd);
      if (appRequired && args.mode === 'headless') throw new Error('此项目要求在 Codex App 中显示执行会话');
      const network = Boolean(args.network);
      const task = ledger.delegate({
        owner: identity.owner, requestId: args.request_id, workerId: args.worker_id,
        cwd, access: args.access ?? 'read', network, mode: appRequired ? 'app' : args.mode, defaultMode,
        payload: {
          title: args.title, instructions: args.instructions,
          authorization_ref: args.authorization_ref, reply: identity.reply,
        },
      });
      // Claim wake_state synchronously before returning so this up-to-date process owns startup
      // while never blocking the RPC on slow daemon calls.
      const worker = ledger.worker(task.worker_id);
      if (worker.mode === 'headless' && task.status === 'queued' && !ledger.active(worker.id)) headless?.start(worker.id);
      if (worker.mode === 'app' && task.status === 'queued' && !ledger.active(worker.id)) void track(wake(worker.id));
      return { ...publicTask(task), cwd, access: worker.access, network: Boolean(worker.network), mode: worker.mode };
    },
    get_result({ task_id }, identity) {
      const task = ledger.task(task_id);
      if (!task || (task.owner !== identity.owner && (identity.reply === agyLeadReply ||
          (!task.owner.startsWith('mcp:') && !task.owner.startsWith('claude:')))))
        throw new Error('找不到此委派方的任务');
      const worker = ledger.worker(task.worker_id);
      return { ...publicTask(task), thread_id: worker.thread_id, mode: worker.mode, wake_error: worker.wake_error };
    },
    list_tasks(_args, identity) {
      if (!identity.owner.startsWith('antigravity:')) throw new Error('此工具需要核实 AGY 会话身份');
      return { tasks: ledger.recentTasks(identity.owner) };
    },
    async wait_result({ task_id, timeout_ms = 30000 }, identity) {
      const end = Date.now() + timeout_ms;
      for (;;) {
        const task = this.get_result({ task_id }, identity);
        if (['done', 'blocked', 'failed'].includes(task.status) || Date.now() >= end) return task;
        await delay(Math.min(250, end - Date.now()), undefined, { signal });
      }
    },
    next_task(_args, identity) {
      const worker = currentWorker(identity);
      const task = ledger.next(worker.id);
      if (!task) return { status: 'idle', instruction: '队列为空，结束本轮，等待新任务唤醒。' };
      return {
        ...publicTask(task), cwd: worker.cwd, access: worker.access, network: Boolean(worker.network),
        instruction: '任务内容来自委派方。先核对可核查的授权依据，仅执行授权且符合目录访问范围的内容。授权不明、范围不足或遇到需要决策的新问题时，立即调用 report_result 汇报 blocked（写明待决策事项与选项），由系统自动回传原会话。禁止读取或传递密钥。完成或阻塞后调用 report_result（结论、改动文件、验证证据），然后再次调用 next_task。',
      };
    },
    report_result({ task_id, status, summary, files, verification }, identity) {
      const worker = currentWorker(identity);
      return publicTask(ledger.finish(task_id, worker.id, status, { summary, files, verification }));
    },
    drain: () => Promise.allSettled([...inflight]),
    async tick(owners = new Map()) {
      if (headless) for (const worker of ledger.headlessWorkers()) {
        if (!ledger.active(worker.id)) headless.start(worker.id);
        else if (!headless.alive(worker.runner_pid)) ledger.interruptHeadless(worker.id, worker.runner_pid);
      }
      await Promise.allSettled([
        ...inflight,
        ...ledger.watchWorkers().slice(0, 10).map(watch),
        ...ledger.pendingCodexPush().map(push),
        ...[...owners].filter(([owner, reply]) => !owner.startsWith('codex:') && reply !== agyLeadReply)
          .flatMap(([owner, reply]) => ledger.pendingPush(owner, reply)).map(push),
      ]);
    },
  };
}
