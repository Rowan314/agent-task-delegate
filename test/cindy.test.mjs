import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { openLedger } from '../lib/ledger/store.mjs';
import { cindyClientId, relaySchedule, resultReport } from '../scripts/cindy.mjs';

const taskId = '093ff84b-e105-4082-a2f7-c90083033063';

test('Cindy 自动化绑定原会话，重复获取参数使用同一名称', () => {
  const relay = relaySchedule('original-cindy-session');
  assert.equal(relay.targetSessionId, 'original-cindy-session');
  assert.equal(relay.name, relaySchedule('original-cindy-session').name);
  assert.equal(relay.executionMode, 'script');
  assert.equal(relay.recurring, true);
  assert.deepEqual(relay.scriptConfig.capabilities, ['sessions.dispatch']);
  assert.throws(() => relaySchedule(''));
});

test('回报保留任务终态和验证证据，也可表达等待与阻塞', () => {
  const result = resultReport({ id: taskId, status: 'done', result: {
    summary: '42', files: [], verification: ['31 + 11'],
  } });
  assert.equal(result.summary, '42');
  assert.deepEqual(result.verification, ['31 + 11']);
  assert.equal(resultReport({ id: taskId, status: 'running' }).status, 'running');
  assert.equal(resultReport({ id: taskId, status: 'blocked', wake_error: 'daemon unavailable' }).summary,
    'daemon unavailable');
});

test('Cindy 补接在运行期间保持待等状态，终态回报只属于绑定的原会话', () => {
  const ledger = openLedger(':memory:');
  try {
    const owner = `mcp:${cindyClientId('origin')}`;
    const task = ledger.delegate({
      owner, requestId: randomUUID(), cwd: '/tmp', access: 'read',
      payload: { title: '旧任务', reply: null },
    });
    ledger.followForCindy(task.id, owner);
    ledger.followForCindy(task.id, owner);
    assert.throws(() => ledger.followForCindy(task.id, 'mcp:another-origin'));
    ledger.next(task.worker_id);
    assert.deepEqual(ledger.pendingCindyFollowups(owner), []);
    ledger.finish(task.id, task.worker_id, 'done', { summary: '42', files: [], verification: [] });
    assert.deepEqual(ledger.pendingCindyFollowups('mcp:another-origin'), []);
    assert.deepEqual(ledger.pendingCindyFollowups(owner).map(result => result.id), [task.id]);
    ledger.recordCindyFollowup(task.id);
    assert.deepEqual(ledger.pendingCindyFollowups(owner), []);
  } finally {
    ledger.close();
  }
});
