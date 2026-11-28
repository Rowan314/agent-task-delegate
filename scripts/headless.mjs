import { join } from 'node:path';
import { openLedger } from '../lib/ledger/store.mjs';
import { runHeadless } from '../lib/executors/codex/headless.mjs';

const [directory, id] = process.argv.slice(2);
const ledger = openLedger(join(directory, 'tasks.sqlite'));
try {
  for (let task; (task = ledger.claimHeadless(id, process.pid));) {
    let report;
    let failed = false;
    try {
      report = await runHeadless(ledger.worker(id), task, thread => ledger.bindHeadless(id, process.pid, thread));
    } catch (error) {
      failed = true;
      report = { status: 'failed', summary: String(error.message).slice(0, 700), files: [],
        verification: ['后台执行未取得可信的完成回执。请检查工作目录，再决定是否重新派单。'] };
    }
    const { status, ...result } = report;
    ledger.finish(task.id, id, status, result, failed);
    if (failed) break;
  }
} finally {
  ledger.close();
}
