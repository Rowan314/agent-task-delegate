import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { validateArgs } from '../../service/tools.mjs';
import { resolveCodexRuntimeBin, isCodexThreadUuid } from '../../transports/codex-queue.mjs';

const schema = fileURLToPath(new URL('./result-schema.json', import.meta.url));
const runner = fileURLToPath(new URL('../../../scripts/headless.mjs', import.meta.url));

export function startHeadless(stateDir, id) {
  const proc = spawn(process.execPath, [runner, stateDir, id], { detached: true, stdio: 'ignore' });
  proc.on('error', () => {});
  proc.unref();
}

export function alive(pid) {
  if (!Number.isInteger(pid) || pid < 1) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error.code !== 'ESRCH'; }
}

export function runHeadless(worker, task, bind, env = process.env) {
  const network = Boolean(worker.network);
  if (network && worker.access !== 'write') {
    return Promise.reject(new Error('后台只读沙箱不支持开启网络权限；需要网络或 SSH 时请使用 write 或 app 模式'));
  }
  const effective = { ...env, CODEX_HOME: env.AGENT_TASK_DELEGATE_CODEX_HOME ?? join(homedir(), '.codex') };
  const prompt = [
    '以下是独立委派任务。核对授权出处，严格按工作目录与访问范围执行。',
    '完成任务，或遇到授权不足、范围不清、需要人工决策的新问题时，立即按结果 schema 回报（done / blocked / failed；需决策时用 blocked 写明待决策事项与选项），由系统自动回传给原会话。',
    '切勿读取、输出或在结果中包含密钥。仅完成本项任务。',
    JSON.stringify({ title: task.title, instructions: task.instructions, authorization_ref: task.authorization_ref,
      cwd: worker.cwd, access: worker.access, network }),
  ].join('\n');
  const options = [
    '-m', 'gpt-6.2-sol', '-c', 'model_reasoning_effort="high"', '-c', 'service_tier="default"',
    '-c', 'approval_policy="never"', '--sandbox', worker.access === 'write' ? 'workspace-write' : 'read-only',
    '-c', 'sandbox_workspace_write.writable_roots=[]',
    '-c', 'sandbox_workspace_write.exclude_tmpdir_env_var=true',
    '-c', 'sandbox_workspace_write.exclude_slash_tmp=true',
    '-c', `sandbox_workspace_write.network_access=${network ? 'true' : 'false'}`,
    ...(network ? ['-c', 'features.network_proxy=false'] : []),
    '-C', worker.cwd, '--skip-git-repo-check',
  ];
  const structured = ['--json', '--output-schema', schema];
  const args = worker.thread_id
    ? ['exec', ...options, 'resume', ...structured, worker.thread_id, '-']
    : ['exec', ...options, ...structured, '-'];
  delete effective.CODEX_THREAD_ID;
  return new Promise((resolve, reject) => {
    const proc = spawn(resolveCodexRuntimeBin(effective), args, {
      cwd: worker.cwd, env: effective, stdio: ['pipe', 'pipe', 'ignore'],
    });
    let last;
    let thread;
    let completed = false;
    let failed = false;
    let protocolError;
    createInterface({ input: proc.stdout }).on('line', line => {
      try {
        let event;
        try { event = JSON.parse(line); } catch { throw new Error('后台 Codex 事件格式无效'); }
        if (event.type === 'thread.started') {
          if (!isCodexThreadUuid(event.thread_id)) throw new Error('Codex 未提供有效的执行会话 ID');
          bind(event.thread_id);
          thread = event.thread_id;
        } else if (event.type === 'item.completed' && event.item?.type === 'agent_message') {
          last = event.item.text;
        } else if (event.type === 'turn.completed') {
          completed = true;
        } else if (event.type === 'turn.failed') {
          failed = true;
        }
      } catch (error) {
        protocolError ??= error;
        proc.kill();
      }
    });
    proc.stdin.on('error', error => { protocolError ??= error; });
    proc.on('error', reject);
    proc.on('close', (code, signal) => {
      try {
        if (protocolError) throw protocolError;
        if (code !== 0 || signal || !thread || !completed || failed)
          throw new Error(`后台 Codex 运行失败（${signal ? `信号 ${signal}` : `退出码 ${code}`}）`);
        let result;
        try { result = JSON.parse(last); } catch { throw new Error('后台 Codex 未返回有效的结构化结果'); }
        validateArgs('report_result', { task_id: task.id, ...result });
        resolve(result);
      } catch (error) { reject(error); }
    });
    proc.stdin.end(prompt);
  });
}
