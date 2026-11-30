import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { agyLeadInstructions } from '../lib/core/agy-lead.mjs';
import { alive } from '../lib/executors/codex/headless.mjs';
import { openLedger } from '../lib/ledger/store.mjs';
import { agyReportMessage, claimAgyReports, settleAgyReports } from '../lib/notify/agy-lead.mjs';

const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
const modelOptions = { model: { type: 'string' }, resume: { type: 'string' }, help: { type: 'boolean' } };
const server = 'agent-task-delegate_agent_task_delegate';
const allowedTools = ['delegate_task', 'get_result', 'list_tasks'].map(tool => `mcp(${server}/${tool})`);

function main() {
  const { values: { model, resume, help } } = parseArgs({ options: modelOptions });
  if (help) {
    console.log('node scripts/agy-lead.mjs [--model <AGY 模型>] [--resume <AGY 会话 ID>]');
    return;
  }
  if (resume && !uuid.test(resume)) throw new Error('--resume 需要 AGY 会话 UUID');
  const stateDir = process.env.AGENT_TASK_DELEGATE_STATE_DIR ?? join(homedir(), '.local/share/agent-task-delegate');
  const ledger = openLedger(join(stateDir, 'tasks.sqlite'));
  runLead({ ledger, model, resume, stateDir });
}

function runLead({ ledger, model, resume, stateDir }) {
  // AGY print mode cannot show a permission prompt. Grant only this plugin's leader tools.
  const settings = JSON.stringify({ permissions: { allow: allowedTools } });
  const args = ['--print', '', '--input-format', 'stream-json', '--output-format', 'stream-json', '--settings', settings];
  if (model) args.push('--model', model);
  if (resume) args.push('--conversation', resume);
  const child = spawn(process.env.AGENT_TASK_DELEGATE_AGY_BIN ?? 'agy', args, {
    env: { ...process.env, AGENT_TASK_DELEGATE_STATE_DIR: stateDir, AGENT_TASK_DELEGATE_AGY_LEADER: '1' },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const input = createInterface({ input: process.stdin });
  const events = createInterface({ input: child.stdout });
  const interactive = Boolean(process.stdin.isTTY);
  const queued = [];
  let owner;
  let id;
  let turn;
  let eof = false;
  let closing = false;
  let firstUserTurn = true;

  function fail(error) {
    if (closing) return;
    console.error(`AGY 领队：${error.message}`);
    process.exitCode = 1;
    stop(true);
  }

  function stop(terminate = false) {
    if (closing) return;
    closing = true;
    clearInterval(timer);
    clearTimeout(startup);
    input.close();
    process.stdin.pause();
    child.stdin.end();
    if (terminate) child.kill();
  }

  function send(text, reports = []) {
    turn = { reports };
    child.stdin.write(JSON.stringify({ event: 'user', message: {
      role: 'user', content: [{ type: 'text', text }],
    } }) + '\n');
  }

  function advance() {
    if (!owner || turn || closing) return;
    const reports = claimAgyReports(ledger, owner);
    if (reports.length) {
      for (const task of reports) console.log(`[Codex → AGY] ${task.title} · ${task.status} · ${task.id}`);
      send(agyReportMessage(reports), reports);
    } else if (queued.length) {
      const userInput = queued.shift();
      const text = firstUserTurn ? `${agyLeadInstructions}\n\nRowan 的消息：\n${userInput}` : userInput;
      firstUserTurn = false;
      send(text);
    } else if (eof && !ledger.hasAgyWork(owner)) {
      stop();
    }
  }

  function safely(fn) {
    try { fn(); } catch (error) { fail(error); }
  }

  const timer = setInterval(() => safely(advance), 750);
  const startup = setTimeout(() => fail(new Error('AGY 未返回会话初始化回执')), 30000);
  input.on('line', line => safely(() => {
    if (line.trim() === '/exit') { stop(true); return; }
    if (line.trim()) queued.push(line);
    advance();
  }));
  input.on('close', () => safely(() => { eof = true; advance(); }));
  events.on('line', line => safely(() => {
    if (closing) return;
    const event = JSON.parse(line);
    if (event.event === 'init') {
      const current = event.conversation_id?.toLowerCase();
      if (id || !uuid.test(current ?? '') || (resume && current !== resume.toLowerCase()))
        throw new Error('AGY 返回的会话 ID 不匹配');
      const candidate = `antigravity:${current}`;
      if (!ledger.claimAgyLead(candidate, process.pid, alive)) throw new Error('此 AGY 会话已有领队终端');
      id = current;
      owner = candidate;
      clearTimeout(startup);
      console.log(`AGY 领队 · 会话 ${id}`);
      if (interactive) console.log('输入任务或回复，回车发送。输入 /exit 退出，之后可用 --resume 恢复。');
      advance();
    } else if (event.event === 'result') {
      const result = event.result;
      if (!turn || result?.conversation_id !== id) throw new Error('AGY 返回未匹配的本轮回执');
      const confirmed = result.status === 'SUCCESS';
      settleAgyReports(ledger, turn.reports, confirmed);
      const wasReport = turn.reports.length > 0;
      turn = undefined;
      if (!confirmed) {
        if (wasReport) console.error('Codex 回报的接收回执未确认，可恢复会话后用 list_tasks 核对。');
        throw new Error(`AGY 本轮未完成（${result.status ?? '无状态'}）`);
      }
      if (result.response?.trim()) console.log(`AGY：${result.response.trim()}`);
      advance();
    }
  }));
  child.stdin.on('error', fail);
  child.on('error', fail);
  child.on('close', (code, signal) => {
    if (!closing) fail(new Error('AGY 进程提前结束'));
    if (eof && code !== 0 && !signal) process.exitCode = 1;
    if (turn?.reports.length) settleAgyReports(ledger, turn.reports, false);
    if (owner) ledger.releaseAgyLead(owner, process.pid);
    ledger.close();
  });
  process.once('SIGINT', () => stop(true));
  process.once('SIGTERM', () => stop(true));
}

try { main(); } catch (error) {
  console.error(`AGY 领队：${error.message}`);
  process.exitCode = 1;
}
