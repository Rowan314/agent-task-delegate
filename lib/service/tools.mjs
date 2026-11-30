const string = (description, maxLength = 400) => ({ type: 'string', minLength: 1, maxLength, description });
const id = description => ({ ...string(description, 36), pattern: '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' });
const enumeration = (...values) => ({ type: 'string', enum: values });
const strings = description => ({ type: 'array', maxItems: 100, items: string(description, 2048) });
const define = (name, description, properties, required = Object.keys(properties)) => ({
  name, description,
  annotations: {
    readOnlyHint: ['get_result', 'wait_result', 'list_tasks'].includes(name),
    destructiveHint: false,
    openWorldHint: false,
  },
  inputSchema: { type: 'object', properties, required, additionalProperties: false },
});
const taskId = id('委派回执中的任务 ID');
export const tools = [
  define('delegate_task', '由非 Codex 宿主将已获授权的任务交给 Codex（Codex 自身不委派，直接执行）。派单后无需轮询，Codex 完成或遇到需要决策的新问题时会自动回传。同一项目和访问范围内，可使用 worker_id 续派。',
    {
      request_id: id('本次委派唯一 UUID，原样重试复用'),
      title: string('任务名称', 100), instructions: string('完整任务及验收标准', 16000),
      authorization_ref: string('可核查的用户授权出处，必填', 2048),
      cwd: string('工作目录绝对路径；app 模式要求已登记的 Codex App 项目根目录', 1024),
      mode: enumeration('headless', 'app'),
      access: enumeration('read', 'write'),
      network: { type: 'boolean', description: '是否允许网络与 SSH 访问，默认 false' },
      worker_id: id('续派到已有执行会话时填写'),
    }, ['request_id', 'title', 'instructions', 'authorization_ref', 'cwd']),
  define('get_result', '收到回传通知后读取任务状态、Codex 会话和完整结果；不要在循环中轮询。', { task_id: taskId }),
  define('list_tasks', '查看当前 AGY 会话最近派发的任务和 Codex worker_id，用于恢复上下文和按需核实进度。请勿轮询。', {}),
  define('wait_result', '仅用于脚本或验收场景的短时等待（最多 45 秒）；Antigravity、Claude、Cindy 对话中请勿循环轮询，直接等待 Codex 自动回传。', {
    task_id: taskId, timeout_ms: { type: 'integer', minimum: 0, maximum: 45000 },
  }, ['task_id']),
  define('next_task', 'Codex 执行会话领取队列下一项或重读进行中的任务。仅当前绑定执行会话可用。', {}),
  define('report_result', 'Codex 执行会话在完成任务或遇到需要决策的新问题时立即回报，系统自动回传原会话，然后调用 next_task。仅当前绑定执行会话可用。', {
    task_id: taskId, status: enumeration('done', 'blocked', 'failed'),
    summary: string('任务结果、阻塞原因或待决策事项', 8000), files: strings('改动文件完整路径'),
    verification: strings('验证命令、退出码、证据或未执行原因'),
  }),
];

const codexExecutorTools = new Set(['next_task', 'report_result']);
const agyLeadTools = new Set(['delegate_task', 'get_result', 'list_tasks']);
export function toolsForHost(host) {
  if (host === 'codex') return tools.filter(tool => codexExecutorTools.has(tool.name));
  if (host === 'antigravity') return tools.filter(tool => agyLeadTools.has(tool.name));
  return tools.filter(tool => tool.name !== 'list_tasks');
}

function matches(schema, value) {
  if (schema.type === 'boolean') return typeof value === 'boolean';
  if (schema.type === 'array') return Array.isArray(value) && value.length <= schema.maxItems && value.every(x => matches(schema.items, x));
  if (schema.type === 'integer') return Number.isInteger(value) && value >= schema.minimum && value <= schema.maximum;
  return typeof value === 'string' && value.trim().length > 0 &&
    (!schema.maxLength || value.length <= schema.maxLength) &&
    (!schema.pattern || new RegExp(schema.pattern).test(value)) &&
    (!schema.enum || schema.enum.includes(value));
}

export function validateArgs(name, args) {
  const schema = tools.find(tool => tool.name === name)?.inputSchema;
  if (!schema) throw new Error('未知委派工具');
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('参数须为对象');
  for (const key of schema.required) if (!Object.hasOwn(args, key)) throw new Error(`缺少参数 ${key}`);
  for (const [key, value] of Object.entries(args)) {
    if (!Object.hasOwn(schema.properties, key) || !matches(schema.properties[key], value))
      throw new Error(`参数 ${key} 无效`);
  }
}
