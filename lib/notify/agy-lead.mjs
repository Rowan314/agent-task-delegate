import { agyLeadReply } from '../core/agy-lead.mjs';

export function claimAgyReports(ledger, owner) {
  return ledger.pendingPush(owner, agyLeadReply).filter(task => ledger.pushState(task.id, 'pending', 'sending'));
}

export function agyReportMessage(tasks) {
  const receipts = tasks.map(task => `任务 ${task.id} (${task.status})`).join('\n');
  return `[Codex 回报]\n${receipts}\n请用 get_result 核对每项任务的结果和验证证据，再决定如何汇报或续派。`;
}

export function settleAgyReports(ledger, tasks, confirmed) {
  for (const task of tasks) ledger.pushState(task.id, 'sending', confirmed ? 'submitted' : 'unconfirmed');
}
