import { mkdirSync, chmodSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { agyLeadReply } from '../core/agy-lead.mjs';

const terminal = new Set(['done', 'blocked', 'failed']);
const decode = row => row && (({ request, result, ...fields }) =>
  ({ ...fields, ...JSON.parse(request), result: JSON.parse(result) }))(row);

export function openLedger(file = join(homedir(), '.local/share/agent-task-delegate/tasks.sqlite')) {
  if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(file);
  if (file !== ':memory:') chmodSync(file, 0o600);
  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS workers (
      id TEXT PRIMARY KEY, thread_id TEXT UNIQUE, cwd TEXT NOT NULL,
      access TEXT NOT NULL, owner TEXT NOT NULL, wake_state TEXT,
      wake_error TEXT, wake_since INTEGER
    );
    CREATE TABLE IF NOT EXISTS tasks (
      id TEXT PRIMARY KEY, worker_id TEXT NOT NULL REFERENCES workers(id),
      owner TEXT NOT NULL, request_id TEXT NOT NULL, request TEXT NOT NULL,
      status TEXT NOT NULL, result TEXT, created INTEGER NOT NULL,
      started INTEGER, finished INTEGER, push_status TEXT,
      UNIQUE(owner, request_id)
    );
    CREATE TABLE IF NOT EXISTS cindy_followups (
      task_id TEXT PRIMARY KEY REFERENCES tasks(id), owner TEXT NOT NULL, delivered INTEGER
    );
    CREATE TABLE IF NOT EXISTS agy_leads (owner TEXT PRIMARY KEY, pid INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS tasks_by_owner ON tasks(owner, created DESC);
    CREATE INDEX IF NOT EXISTS task_queue ON tasks(worker_id, status, created);
    CREATE UNIQUE INDEX IF NOT EXISTS worker_running ON tasks(worker_id) WHERE status = 'running';
  `);
  const stmt = sql => db.prepare(sql);
  const worker = id => stmt('SELECT * FROM workers WHERE id=?').get(id);
  const task = id => decode(stmt('SELECT * FROM tasks WHERE id=?').get(id));
  function transaction(fn) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const value = fn();
      db.exec('COMMIT');
      return value;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  transaction(() => {
    const columns = stmt('PRAGMA table_info(workers)').all().map(column => column.name);
    if (!columns.includes('mode')) db.exec("ALTER TABLE workers ADD COLUMN mode TEXT NOT NULL DEFAULT 'app'");
    if (!columns.includes('runner_pid')) db.exec('ALTER TABLE workers ADD COLUMN runner_pid INTEGER');
    if (!columns.includes('network')) db.exec('ALTER TABLE workers ADD COLUMN network INTEGER NOT NULL DEFAULT 0');
  });

  function blockQueued(workerId, summary) {
    const result = JSON.stringify({ summary, files: [], verification: [] });
    stmt(`UPDATE tasks SET status='blocked',result=?,finished=?,
      push_status=CASE WHEN json_extract(request,'$.reply') IS NOT NULL THEN 'pending' END
      WHERE worker_id=? AND status='queued'`).run(result, Date.now(), workerId);
  }

  return {
    worker,
    headlessWorkers() {
      return stmt(`SELECT w.* FROM workers w WHERE w.mode='headless' AND w.wake_state='headless'
        AND EXISTS (SELECT 1 FROM tasks t WHERE t.worker_id=w.id AND t.status IN ('running','queued'))`).all();
    },
    claimHeadless(id, pid) {
      return transaction(() => {
        const current = worker(id);
        if (current?.mode !== 'headless' || current.wake_state !== 'headless') return null;
        if (stmt("SELECT 1 FROM tasks WHERE worker_id=? AND status='running'").get(id)) return null;
        const next = stmt("SELECT id FROM tasks WHERE worker_id=? AND status='queued' ORDER BY created,rowid LIMIT 1").get(id);
        if (!next) return null;
        stmt("UPDATE workers SET runner_pid=? WHERE id=?").run(pid, id);
        stmt("UPDATE tasks SET status='running',started=? WHERE id=?").run(Date.now(), next.id);
        return task(next.id);
      });
    },
    bindHeadless(id, pid, threadId) {
      const current = worker(id);
      if (current?.runner_pid !== pid || (current.thread_id && current.thread_id !== threadId))
        throw new Error('后台会话与队列绑定不一致');
      stmt('UPDATE workers SET thread_id=? WHERE id=?').run(threadId, id);
    },
    interruptHeadless(id, pid) {
      transaction(() => {
        const current = worker(id);
        if (current?.runner_pid !== pid || current.wake_state !== 'headless' ||
            !stmt("SELECT 1 FROM tasks WHERE worker_id=? AND status='running'").get(id)) return;
        const summary = '后台进程已退出，执行结果不明。请核对已产生的改动后重新派单。';
        stmt("UPDATE workers SET wake_state='blocked',wake_error=?,runner_pid=NULL WHERE id=?").run(summary, id);
        stmt(`UPDATE tasks SET status='blocked',result=?,finished=?,
          push_status=CASE WHEN json_extract(request,'$.reply') IS NOT NULL THEN 'pending' END
          WHERE worker_id=? AND status IN ('running','queued')`)
          .run(JSON.stringify({ summary, files: [], verification: [] }), Date.now(), id);
      });
    },
    task,
    close: () => db.close(),
    workerForThread: id => stmt('SELECT * FROM workers WHERE thread_id=?').get(id),
    bind(id, threadId) {
      stmt("UPDATE workers SET thread_id=? WHERE id=? AND wake_state='sending' AND thread_id IS NULL").run(threadId, id);
      if (worker(id)?.thread_id !== threadId) throw new Error('执行会话绑定冲突');
    },
    delegate({ owner, requestId, workerId, cwd, access, network = false, mode, defaultMode = 'app', payload }) {
      const request = JSON.stringify(payload);
      const net = network ? 1 : 0;
      return transaction(() => {
        const prior = stmt(`SELECT t.*, w.cwd, w.access, w.network, w.mode FROM tasks t JOIN workers w
          ON w.id=t.worker_id WHERE t.owner=? AND t.request_id=?`).get(owner, requestId);
        if (prior) {
          const previous = JSON.parse(prior.request);
          if (previous.reply === null && payload.reply === 'cindy') previous.reply = 'cindy';
          if (JSON.stringify(previous) !== request || prior.cwd !== cwd || prior.access !== access ||
              Boolean(prior.network) !== Boolean(net) || (mode && prior.mode !== mode) ||
              (workerId && prior.worker_id !== workerId)) throw new Error('同一 request_id 的任务参数不能变化');
          return task(prior.id);
        }
        if (workerId) {
          const current = worker(workerId);
          if (!current || current.owner !== owner || current.cwd !== cwd || current.access !== access ||
              Boolean(current.network) !== Boolean(net) || (mode && current.mode !== mode) ||
              current.wake_state === 'blocked')
            throw new Error('续派任务须使用同一委派方、项目、访问范围、网络权限和执行模式');
        } else {
          workerId = randomUUID();
          const selected = mode ?? defaultMode;
          stmt('INSERT INTO workers (id,cwd,access,network,owner,mode,wake_state) VALUES (?,?,?,?,?,?,?)')
            .run(workerId, cwd, access, net, owner, selected, selected === 'headless' ? 'headless' : null);
        }
        const id = randomUUID();
        stmt(`INSERT INTO tasks (id,worker_id,owner,request_id,request,status,created)
          VALUES (?,?,?,?,?,'queued',?)`).run(id, workerId, owner, requestId, request, Date.now());
        return task(id);
      });
    },
    beginWake(id) {
      return stmt(`UPDATE workers SET wake_state='sending',wake_since=?,wake_error=NULL WHERE id=?
        AND (wake_state IS NULL OR wake_state='retry') AND EXISTS
        (SELECT 1 FROM tasks WHERE worker_id=? AND status='queued')
        AND NOT EXISTS (SELECT 1 FROM tasks WHERE worker_id=? AND status='running')`)
        .run(Date.now(), id, id, id).changes === 1;
    },
    wakeOutcome(id, state, error = null) {
      stmt("UPDATE workers SET wake_state=?,wake_error=?,wake_since=? WHERE id=? AND wake_state='sending'")
        .run(state, error, Date.now(), id);
    },
    settleWake(id, since, state, error = null) {
      return stmt('UPDATE workers SET wake_state=?,wake_error=? WHERE id=? AND wake_since=? AND wake_state IN (\'sent\',\'sending\')')
        .run(state, error, id, since).changes === 1;
    },
    watchWorkers() {
      return stmt(`SELECT w.* FROM workers w WHERE mode='app' AND (wake_state IN ('sent','sending','retry')
        OR EXISTS (SELECT 1 FROM tasks t WHERE t.worker_id=w.id AND t.status IN ('running','queued') AND w.wake_state IS NULL))`).all();
    },
    next(workerId) {
      return transaction(() => {
        const active = stmt("SELECT id FROM tasks WHERE worker_id=? AND status='running'").get(workerId);
        const queued = stmt("SELECT id FROM tasks WHERE worker_id=? AND status='queued' ORDER BY created,rowid LIMIT 1").get(workerId);
        stmt('UPDATE workers SET wake_state=NULL,wake_error=NULL WHERE id=?').run(workerId);
        if (active) return task(active.id);
        if (!queued) return null;
        stmt("UPDATE tasks SET status='running',started=? WHERE id=?").run(Date.now(), queued.id);
        return task(queued.id);
      });
    },
    finish(id, workerId, status, result, halt = false) {
      if (!terminal.has(status)) throw new Error('结果状态须为 done、blocked 或 failed');
      return transaction(() => {
        const current = task(id);
        if (!current || current.worker_id !== workerId) throw new Error('任务不属于此执行会话');
        if (terminal.has(current.status)) {
          if (current.status !== status || JSON.stringify(current.result) !== JSON.stringify(result))
            throw new Error('已汇报的结果不能覆盖');
          return current;
        }
        if (current.status !== 'running') throw new Error('请先领取任务');
        stmt(`UPDATE tasks SET status=?,result=?,finished=?,push_status=?
          WHERE id=?`).run(status, JSON.stringify(result), Date.now(), current.reply ? 'pending' : null, id);
        if (halt) {
          const summary = '前一项后台执行未确认完成。请核对工作目录后重新派单。';
          stmt("UPDATE workers SET wake_state='blocked',wake_error=? WHERE id=?").run(summary, workerId);
          blockQueued(workerId, summary);
        }
        return task(id);
      });
    },
    blockPending: blockQueued,
    active(workerId) {
      return decode(stmt("SELECT * FROM tasks WHERE worker_id=? AND status='running'").get(workerId));
    },
    peekQueued(workerId) {
      return decode(stmt("SELECT * FROM tasks WHERE worker_id=? AND status='queued' ORDER BY created,rowid LIMIT 1").get(workerId));
    },
    pendingPush(owner, reply = null) {
      return stmt(`SELECT * FROM tasks WHERE owner=? AND push_status='pending'
        AND (? IS NULL OR json_extract(request,'$.reply')=?) ORDER BY finished,rowid LIMIT 20`).all(owner, reply, reply).map(decode);
    },
    recentTasks(owner) {
      return stmt(`SELECT t.id, t.worker_id, w.thread_id, w.cwd, w.mode, t.status, t.push_status,
        json_extract(t.request,'$.title') AS title FROM tasks t JOIN workers w ON w.id=t.worker_id
        WHERE t.owner=? ORDER BY t.created DESC,t.rowid DESC LIMIT 30`).all(owner);
    },
    claimAgyLead(owner, pid, isAlive) {
      return transaction(() => {
        const current = stmt('SELECT pid FROM agy_leads WHERE owner=?').get(owner);
        if (current && isAlive(current.pid)) return false;
        stmt('INSERT OR REPLACE INTO agy_leads (owner,pid) VALUES (?,?)').run(owner, pid);
        // A crashed relay may have submitted a turn before saving its result.
        stmt(`UPDATE tasks SET push_status='unconfirmed' WHERE owner=? AND push_status='sending'
          AND json_extract(request,'$.reply')=?`).run(owner, agyLeadReply);
        return true;
      });
    },
    releaseAgyLead(owner, pid) {
      stmt('DELETE FROM agy_leads WHERE owner=? AND pid=?').run(owner, pid);
    },
    hasAgyWork(owner) {
      return Boolean(stmt(`SELECT 1 FROM tasks WHERE owner=? AND json_extract(request,'$.reply')=?
        AND (status IN ('queued','running') OR push_status='pending') LIMIT 1`).get(owner, agyLeadReply));
    },
    followForCindy(id, owner) {
      return transaction(() => {
        const current = task(id);
        if (!current) throw new Error('找不到指定任务');
        if (current.owner.startsWith('mcp:') && current.owner !== owner)
          throw new Error('此任务已绑定其他 Cindy 对话');
        if (current.reply === 'cindy') return;
        stmt('INSERT OR IGNORE INTO cindy_followups(task_id, owner) VALUES (?,?)').run(id, owner);
        if (stmt('SELECT owner FROM cindy_followups WHERE task_id=?').get(id)?.owner !== owner)
          throw new Error('此任务已绑定其他 Cindy 对话');
      });
    },
    pendingCindyFollowups(owner) {
      return stmt(`SELECT t.* FROM cindy_followups f JOIN tasks t ON t.id=f.task_id
        WHERE f.owner=? AND f.delivered IS NULL AND t.finished IS NOT NULL
        ORDER BY t.finished,t.rowid LIMIT 20`).all(owner).map(decode);
    },
    recordCindyFollowup(id) {
      stmt('UPDATE cindy_followups SET delivered=? WHERE task_id=? AND delivered IS NULL').run(Date.now(), id);
    },
    pendingCodexPush() {
      return stmt("SELECT * FROM tasks WHERE owner LIKE 'codex:%' AND push_status='pending' ORDER BY finished,rowid LIMIT 20").all().map(decode);
    },
    pushState(id, previous, state) {
      return stmt('UPDATE tasks SET push_status=? WHERE id=? AND push_status=?').run(state, id, previous).changes === 1;
    }
  };
}
