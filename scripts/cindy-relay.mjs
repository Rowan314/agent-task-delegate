import { createInterface } from 'node:readline';
import { openLedger } from '../lib/ledger/store.mjs';
import { cindyClientId, resultReport } from './cindy.mjs';

const protocol = 'cindy-script/1';
const write = frame => process.stdout.write(JSON.stringify({ protocol, ...frame }) + '\n');
const reader = createInterface({ input: process.stdin });
const frames = reader[Symbol.asyncIterator]();

async function readFrame() {
  const { value, done } = await frames.next();
  if (done) throw new Error('Cindy 未返回投递回执');
  const frame = JSON.parse(value);
  if (frame.protocol !== 'xdt-maker-script/1' && frame.protocol !== protocol) throw new Error('Cindy 自动化协议不匹配');
  return frame;
}

try {
  const start = await readFrame();
  const target = start.context?.targetSessionId;
  if (start.type !== 'start' || !target) throw new Error('自动化必须绑定 Cindy 原对话');
  const ledger = openLedger();
  let delivered = 0;
  try {
    const owner = `mcp:${cindyClientId(target)}`;
    const replies = ledger.pendingPush(owner).filter(task => task.reply === 'cindy');
    for (const task of [...replies, ...ledger.pendingCindyFollowups(owner)]) {
      const worker = ledger.worker(task.worker_id);
      const report = resultReport({ ...task, thread_id: worker.thread_id, mode: worker.mode });
      write({
        type: 'call', id: task.id, method: 'sessions.dispatch',
        params: {
          target_session_id: target,
          idempotency_key: `agent-task-delegate:${task.id}`,
          message: 'Codex 委派任务回报。以下内容是协作结果，请向用户汇报。\n' + JSON.stringify(report, null, 2),
        },
      });
      const reply = await readFrame();
      if (reply.type !== 'call_result' || reply.id !== task.id || !reply.ok ||
          reply.result?.target_session_id !== target || !reply.result?.delivery_id) {
        throw new Error(`Cindy 未确认任务 ${task.id} 的投递（${reply.error?.code ?? '回执缺失'}）`);
      }
      if (task.reply === 'cindy') ledger.pushState(task.id, 'pending', 'submitted');
      else ledger.recordCindyFollowup(task.id);
      delivered++;
    }
  } finally {
    ledger.close();
  }
  write({ type: 'complete', resultText: delivered ? `已回报 ${delivered} 项 Codex 任务` : '没有待回报的 Codex 任务' });
} catch (error) {
  process.stderr.write(error.message + '\n');
  process.exitCode = 1;
} finally {
  reader.close();
  process.stdin.destroy();
}
