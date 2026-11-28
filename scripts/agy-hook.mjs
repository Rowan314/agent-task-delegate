import { homedir } from 'node:os';
import { join } from 'node:path';
import { openLedger } from '../lib/ledger/store.mjs';
import { invocationNotice, stopNotice } from '../lib/notify/push.mjs';
import { existsSync } from 'node:fs';
import { recordContext } from '../lib/state/antigravity-context.mjs';

const env = process.env;
const directory = env.AGENT_TASK_DELEGATE_STATE_DIR ?? join(homedir(), '.local/share/agent-task-delegate');
let input = '';
for await (const chunk of process.stdin) input += chunk;
const event = process.argv[2];
const deliver = { stop: stopNotice, invocation: invocationNotice }[event];
let output = event === 'invocation' ? {} : { decision: event === 'stop' ? 'stop' : 'allow' };
try {
  const payload = JSON.parse(input);
  if (deliver) {
    const file = join(directory, 'tasks.sqlite');
    if (existsSync(file)) {
      const ledger = openLedger(file);
      try { output = deliver(ledger, payload); } finally { ledger.close(); }
    }
  } else {
    recordContext(directory, payload, env);
  }
} catch {
  process.stderr.write('Agent Task Delegate 无法登记会话路由或交付通知。\n');
}
// The PreToolUse response leaves the decision to Antigravity's permission policy.
process.stdout.write(JSON.stringify(output) + '\n');
