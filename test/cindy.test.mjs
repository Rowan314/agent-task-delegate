import assert from 'node:assert/strict';
import { test } from 'node:test';
import { relayRequest, resultReport } from '../scripts/cindy.mjs';

const taskId = '093ff84b-e105-4082-a2f7-c90083033063';

test('Cindy 接力绑定指定的原会话和既有任务', () => {
  const relay = relayRequest('original-cindy-session', taskId);
  assert.equal(relay.project_path, null);
  assert.match(relay.message, /target_session_id="original-cindy-session"/);
  assert.ok(relay.message.includes(taskId));
  assert.throws(() => relayRequest('', taskId));
  assert.throws(() => relayRequest('origin', 'invalid'));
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
