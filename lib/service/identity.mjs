import { randomUUID } from 'node:crypto';
import { antigravityCaller } from '../state/antigravity-context.mjs';
import { agyLeadReply } from '../core/agy-lead.mjs';

const uuid = id => typeof id === 'string' && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(id);
function verified(values) {
  const supplied = values.filter(v => v !== undefined);
  const unique = [...new Set(supplied.map(v => typeof v === 'string' && v.toLowerCase()))];
  if (!unique.length) return null;
  if (unique.length !== 1 || !uuid(unique[0])) throw new Error('宿主会话身份无效或冲突');
  return unique[0];
}

export function createIdentity(env = process.env, stateDir) {
  const session = randomUUID();
  const client = env.AGENT_TASK_DELEGATE_CLIENT_ID;
  if (client && !uuid(client)) throw new Error('AGENT_TASK_DELEGATE_CLIENT_ID 须为 UUID');
  const host = env.AGENT_TASK_DELEGATE_HOST;
  return {
    channel: host === 'claude',
    resolve(metadata = {}, tool, args) {
      if (host === 'codex') {
        const turn = metadata['x-codex-turn-metadata'];
        const parsed = typeof turn === 'string' ? JSON.parse(turn) : turn;
        const id = verified([parsed?.thread_id, metadata['openai/threadId'], metadata['openai/thread_id'],
          metadata['codex/threadId'], env.CODEX_THREAD_ID]);
        if (id) return { owner: `codex:${id}`, reply: 'codex', thread: id };
      }
      if (host === 'antigravity') {
        const context = stateDir && tool && antigravityCaller(stateDir, tool, args);
        const id = verified([metadata['antigravity/conversationId'], metadata['antigravity/conversation_id'],
          env.ANTIGRAVITY_CONVERSATION_ID, context ?? undefined]);
        const managed = env.AGENT_TASK_DELEGATE_AGY_LEADER === '1';
        if (id) return { owner: `antigravity:${id}`, reply: managed ? agyLeadReply : 'antigravity' };
        if (managed) throw new Error('无法核实 AGY 领队会话。请检查 Agent Task Delegate 插件及会话钩子。');
      }
      if (host === 'cindy' && client) return { owner: `mcp:${client}`, reply: 'cindy' };
      if (host === 'claude') return { owner: `claude:${session}`, reply: 'claude' };
      return { owner: `mcp:${client ?? session}`, reply: null };
    },
  };
}
