import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { antigravityRoute, recordContext } from '../lib/state/antigravity-context.mjs';
import { openLedger } from '../lib/ledger/store.mjs';
import { createDelegation } from '../lib/service/delegation.mjs';
import { createIdentity } from '../lib/service/identity.mjs';
import { invocationNotice, sendPush, stopNotice } from '../lib/notify/push.mjs';
import { validateArgs } from '../lib/service/tools.mjs';
import { sandboxConfig, sandboxPolicy, verifySettings } from '../lib/executors/codex/session.mjs';

function setup(t, reply = 'antigravity', overrides = {}) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'delegate-test-')));
  const path = join(cwd, 'tasks.sqlite');
  const ledger = openLedger(path);
  const other = openLedger(path);
  t.after(() => {
    other.close();
    ledger.close();
    rmSync(cwd, { recursive: true, force: true });
  });
  const identity = { owner: `${reply}:${randomUUID()}`, reply };
  const executor = { thread: randomUUID() };
  const gotPush = [];
  const wakes = [];
  const codex = {
    start: async (worker, title, bind) => bind(executor.thread),
    read: async () => ({ status: { type: 'idle' } }),
    wake: async worker => { wakes.push(worker.id); return true; },
    ...overrides,
  };
  const service = createDelegation({ ledger, codex, env: {}, sendPush: async task => gotPush.push(task.id) });
  const tick = () => service.tick(new Set([identity.owner]));
  const input = { cwd, title: '验收', instructions: '计算常数', authorization_ref: '测试授权', request_id: randomUUID() };
  const finish = (task, summary = '完成') => service.report_result({
    task_id: task.id, status: 'done', summary, files: [], verification: ['退出码 0'],
  }, executor);
  return { ledger, other, service, identity, executor, gotPush, wakes, tick, input, finish };
}

test('跨进程状态、重复派单、按同一会话顺序领取及回报两项任务', async t => {
  const { other, service, identity, executor, input, tick, finish, gotPush, wakes } = setup(t);
  const one = await service.delegate_task(input, identity);
  assert.equal((await service.delegate_task(input, identity)).id, one.id);
  await assert.rejects(service.delegate_task({ ...input, instructions: '篡改任务' }, identity), /不能变化/);
  const two = await service.delegate_task({ ...input, worker_id: one.worker_id, request_id: randomUUID() }, identity);
  await tick();
  assert.equal(other.worker(one.worker_id).thread_id, executor.thread);
  assert.deepEqual(wakes, [one.worker_id]);
  assert.throws(() => service.next_task({}, identity), /仅供/);
  assert.equal(service.next_task({}, executor).id, one.id);
  assert.equal(service.next_task({}, executor).id, one.id);
  assert.throws(() => finish(two), /先领取/);
  finish(one);
  finish(one);
  assert.throws(() => finish(one, '覆盖'), /不能覆盖/);
  assert.equal(service.next_task({}, executor).id, two.id);
  finish(two);
  assert.equal(service.next_task({}, executor).status, 'idle');
  assert.equal((await service.wait_result({ task_id: two.id }, identity)).status, 'done');
  await tick();
  await tick();
  assert.deepEqual(gotPush, [one.id, two.id]);
  assert.equal(other.task(two.id).push_status, 'submitted');
  const three = await service.delegate_task({ ...input, worker_id: one.worker_id, request_id: randomUUID() }, identity);
  await tick();
  assert.equal(wakes.length, 2);
  assert.equal(service.next_task({}, executor).id, three.id);
});

test('启动失败，queued 转 blocked，可拉取带原因的结果', async t => {
  const { service, identity, input, tick } = setup(t, 'codex', { start: async () => { throw new Error('应用不可用'); } });
  const task = await service.delegate_task(input, identity);
  await tick();
  const result = service.get_result({ task_id: task.id }, identity);
  assert.equal(result.status, 'blocked');
  assert.match(result.result.summary, /应用不可用/);
});

test('不同宿主会话不能冒领或续派相同队列', async t => {
  const { service, identity, input } = setup(t);
  const task = await service.delegate_task(input, identity);
  const other = { owner: `antigravity:${randomUUID()}`, reply: 'antigravity' };
  assert.throws(() => service.get_result({ task_id: task.id }, other), /找不到/);
  await assert.rejects(service.delegate_task({ ...input, worker_id: task.worker_id }, other), /同一委派方/);
});

test('Codex 元数据校验和授权参数校验', () => {
  const thread = randomUUID();
  const identity = createIdentity({ AGENT_TASK_DELEGATE_HOST: 'codex', CODEX_THREAD_ID: thread });
  assert.equal(identity.resolve({ 'x-codex-turn-metadata': JSON.stringify({ thread_id: thread }) }).thread, thread);
  assert.throws(() => identity.resolve({ 'openai/threadId': randomUUID() }), /冲突/);
  assert.throws(() => validateArgs('delegate_task', {}), /缺少参数/);
  assert.throws(() => validateArgs('next_task', { thread_id: thread }), /无效/);
});

test('Claude Channels 和 Codex 通知适配器发出约定的简要结果', async () => {
  const id = randomUUID();
  const task = { id, owner: `claude:${id}`, reply: 'claude', status: 'done', result: { summary: '42\n额外信息' } };
  const calls = [];
  const deps = { notify: (...args) => calls.push(args), codex: { notify: (...args) => calls.push(args) } };
  await sendPush(task, deps);
  await sendPush({ ...task, owner: `codex:${id}`, reply: 'codex' }, deps);
  assert.equal(calls[0][0], 'notifications/claude/channel');
  assert.equal(calls[0][1].meta.task_id, id);
  assert.equal(calls[1][0], id);
  assert.doesNotMatch(calls[1][1], /额外信息/);
});

test('Antigravity 插件钩子只为本服务的工具绑定会话，并与任务账本分开存储临时路由', t => {
  const path = mkdtempSync(join(tmpdir(), 'delegate-hook-test-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  const conversationId = randomUUID();
  const args = { cwd: '/tmp', request_id: randomUUID() };
  const env = { ANTIGRAVITY_LS_ADDRESS: 'localhost:12345', ANTIGRAVITY_CSRF_TOKEN: 'fake-test-token' };
  const identity = createIdentity({ AGENT_TASK_DELEGATE_HOST: 'antigravity' }, path);
  const call = server => ({ conversationId, toolCall: { name: 'call_mcp_tool', args: {
    ServerName: server, ToolName: 'delegate_task', Arguments: JSON.stringify(args),
  } } });
  recordContext(path, call('another_server'), env);
  assert.equal(identity.resolve(undefined, 'delegate_task', args).reply, null);
  recordContext(path, call('agent-task-delegate_agent_task_delegate'), env);
  assert.equal(identity.resolve(undefined, 'delegate_task', { request_id: args.request_id, cwd: args.cwd }).owner,
    `antigravity:${conversationId}`);
  assert.equal(identity.resolve(undefined, 'delegate_task', args).reply, null);
  assert.equal(antigravityRoute(path, conversationId).address, 'localhost:12345');
});

test('Antigravity 正常结束时只给原会话送未回推的任务，取消时不继续', async t => {
  const { ledger, service, identity, input, finish, tick, executor } = setup(t);
  const task = await service.delegate_task(input, identity);
  await service.tick(new Set());
  service.next_task({}, executor);
  finish(task, '42');
  const payload = { terminationReason: 'model_stop', fullyIdle: true, conversationId: identity.owner.split(':')[1] };
  assert.equal(stopNotice(ledger, { ...payload, terminationReason: 'cancelled' }).decision, 'stop');
  assert.equal(stopNotice(ledger, { ...payload, conversationId: randomUUID() }).decision, 'stop');
  const result = stopNotice(ledger, payload);
  assert.equal(result.decision, 'continue');
  assert.ok(result.reason.includes(task.id));
  assert.ok(result.reason.includes('42'));
  assert.equal(stopNotice(ledger, payload).decision, 'stop');
  await tick();
  assert.equal(ledger.task(task.id).push_status, 'submitted');
});

test('Antigravity 在模型调用前只注入原会话的通知一次', async t => {
  const { ledger, service, identity, input, finish, executor } = setup(t);
  const task = await service.delegate_task(input, identity);
  await service.tick(new Set());
  service.next_task({}, executor);
  finish(task, '42');
  const conversationId = identity.owner.split(':')[1];
  assert.deepEqual(invocationNotice(ledger, { conversationId: randomUUID() }), {});
  assert.match(invocationNotice(ledger, { conversationId }).injectSteps[0].systemMessage.systemMessage, new RegExp(task.id));
  assert.deepEqual(invocationNotice(ledger, { conversationId }), {});
});

test('network 权限校验、账本持久化与 Codex App 沙箱策略核验', async t => {
  const { ledger, service, identity, executor, input, tick } = setup(t);
  assert.throws(() => validateArgs('delegate_task', { ...input, network: 'true' }), /network/);
  validateArgs('delegate_task', { ...input, access: 'write', network: true });

  const task = await service.delegate_task({ ...input, access: 'write', network: true }, identity);
  assert.equal(task.network, true);
  assert.equal(ledger.worker(task.worker_id).network, 1);
  await assert.rejects(
    service.delegate_task({ ...input, access: 'write', network: false }, identity),
    /不能变化/,
  );
  await assert.rejects(
    service.delegate_task({ ...input, access: 'write', network: false, worker_id: task.worker_id, request_id: randomUUID() }, identity),
    /网络权限/,
  );
  await tick();
  assert.equal(service.next_task({}, executor).network, true);

  const worker = { cwd: input.cwd, access: 'write', network: 1 };
  assert.equal(sandboxConfig(worker)['sandbox_workspace_write.network_access'], true);
  assert.equal(sandboxConfig(worker)['features.network_proxy'], false);
  assert.equal(sandboxConfig({ ...worker, network: 0 })['features.network_proxy'], undefined);
  assert.equal(sandboxPolicy(worker).networkAccess, true);
  const okResponse = {
    model: 'gpt-6.2-sol', reasoningEffort: 'high', serviceTier: 'default', approvalPolicy: 'never',
    thread: { ephemeral: false, source: 'vscode', cwd: input.cwd },
    sandbox: { type: 'workspaceWrite', writableRoots: [], networkAccess: true, excludeTmpdirEnvVar: true, excludeSlashTmp: true },
  };
  verifySettings(okResponse, worker);
  assert.throws(() => verifySettings({ ...okResponse, sandbox: { ...okResponse.sandbox, networkAccess: false } }, worker), /沙箱/);
  assert.throws(() => verifySettings(okResponse, { ...worker, network: 0 }), /沙箱/);
});
