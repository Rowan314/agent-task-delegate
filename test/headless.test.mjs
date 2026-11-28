import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { openLedger } from '../lib/ledger/store.mjs';
import { executionPolicy } from '../lib/service/execution-mode.mjs';
import { runHeadless } from '../lib/executors/codex/headless.mjs';

function area(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'delegate-headless-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('旧账本队列保持 App，后台队列继承模式并且不能被其他进程重复领取', t => {
  const cwd = area(t);
  const file = join(cwd, 'test.sqlite');
  const previous = new DatabaseSync(file);
  previous.exec(`CREATE TABLE workers (id TEXT PRIMARY KEY, thread_id TEXT UNIQUE, cwd TEXT NOT NULL,
    access TEXT NOT NULL, owner TEXT NOT NULL, wake_state TEXT, wake_error TEXT, wake_since INTEGER);
    INSERT INTO workers (id,cwd,access,owner) VALUES ('old','/tmp','read','owner');`);
  previous.close();
  const ledger = openLedger(file);
  const observer = openLedger(file);
  t.after(() => { observer.close(); ledger.close(); });
  const base = { cwd, access: 'read', owner: 'owner', payload: {}, defaultMode: 'headless' };
  assert.equal(ledger.worker('old').mode, 'app');
  const old = ledger.delegate({ ...base, workerId: 'old', cwd: '/tmp', requestId: randomUUID() });
  assert.equal(ledger.worker(old.worker_id).mode, 'app');
  const first = ledger.delegate({ ...base, requestId: randomUUID() });
  const next = ledger.delegate({ ...base, requestId: randomUUID(), workerId: first.worker_id });
  assert.equal(ledger.worker(first.worker_id).mode, 'headless');
  assert.throws(() => ledger.delegate({ ...base, mode: 'app', requestId: randomUUID(), workerId: first.worker_id }), /执行模式/);
  assert.equal(ledger.beginWake(first.worker_id), false);
  assert.equal(ledger.claimHeadless(first.worker_id, 100).id, first.id);
  assert.equal(observer.claimHeadless(first.worker_id, 200), null);
  observer.interruptHeadless(first.worker_id, 100);
  assert.equal(ledger.task(first.id).status, 'blocked');
  assert.equal(ledger.task(next.id).status, 'blocked');
});

test('可见会话规则覆盖项目子目录，且不匹配名称相近的并列目录', t => {
  const root = area(t);
  writeFileSync(join(root, 'settings.json'), JSON.stringify({ defaultMode: 'headless', appRoots: [root] }));
  const policy = executionPolicy(root);
  assert.equal(policy.defaultMode, 'headless');
  assert.ok(policy.requireApp(join(root, 'child')));
  assert.equal(policy.requireApp(root + '-other'), false);
});

test('后台进程退出失败时不接受看似成功的 JSON 回报', async t => {
  const cwd = area(t);
  const executable = join(cwd, 'fake-codex');
  const id = randomUUID();
  writeFileSync(executable, `#!/bin/sh
cat >/dev/null
printf '%s\\n' '{"type":"thread.started","thread_id":"${id}"}' '{"type":"turn.completed"}'
exit 17
`, { mode: 0o700 });
  await assert.rejects(runHeadless({ cwd, access: 'read' }, {
    id, title: '测试', instructions: '验证错误', authorization_ref: '本地测试',
  }, thread => assert.equal(thread, id), { ...process.env, AGY_CODEX_BRIDGE_CODEX_BIN: executable }), /退出码 17/);
});
