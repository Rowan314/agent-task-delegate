import { mkdirSync, chmodSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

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

  return {
    worker,
    task,
    close: () => db.close(),
    workerForThread: id => stmt('SELECT * FROM workers WHERE thread_id=?').get(id),
    bind(id, threadId) {
      stmt("UPDATE workers SET thread_id=? WHERE id=? AND wake_state='sending' AND thread_id IS NULL").run(threadId, id);
      if (worker(id)?.thread_id !== threadId) throw new Error('执行会话绑定冲突');
    },
    delegate({ owner, requestId, workerId, cwd, access, payload }) {
      const request = JSON.stringify(payload);
      return transaction(() => {
        const prior = stmt(`SELECT t.*, w.cwd, w.access FROM tasks t JOIN workers w
          ON w.id=t.worker_id WHERE t.owner=? AND t.request_id=?`).get(owner, requestId);
        if (prior) {
          if (prior.request !== request || prior.cwd !== cwd || prior.access !== access ||
              (workerId && prior.worker_id !== workerId)) throw new Error('同一 request_id 的任务参数不能变化');
          return task(prior.id);
        }
        if (workerId) {
          const current = worker(workerId);
          if (!current || current.owner !== owner || current.cwd !== cwd || current.access !== access || current.wake_state === 'blocked')
            throw new Error('续派任务须使用同一委派方、项目和访问范围');
        } else {
          workerId = randomUUID();
          stmt('INSERT INTO workers (id,cwd,access,owner) VALUES (?,?,?,?)').run(workerId, cwd, access, owner);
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
      return stmt(`SELECT w.* FROM workers w WHERE wake_state IN ('sent','sending','retry')
        OR EXISTS (SELECT 1 FROM tasks t WHERE t.worker_id=w.id AND t.status IN ('running','queued') AND w.wake_state IS NULL)`).all();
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
    finish(id, workerId, status, result) {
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
        return task(id);
      });
    },
    blockPending(workerId, summary) {
      const result = JSON.stringify({ summary, files: [], verification: [] });
      stmt(`UPDATE tasks SET status='blocked',result=?,finished=?,
        push_status=CASE WHEN json_extract(request,'$.reply') IS NOT NULL THEN 'pending' END
        WHERE worker_id=? AND status='queued'`).run(result, Date.now(), workerId);
    },
    active(workerId) {
      return decode(stmt("SELECT * FROM tasks WHERE worker_id=? AND status='running'").get(workerId));
    },
    pendingPush(owner) {
      return stmt("SELECT * FROM tasks WHERE owner=? AND push_status='pending' ORDER BY finished,rowid LIMIT 20").all(owner).map(decode);
    },
    pendingCodexPush() {
      return stmt("SELECT * FROM tasks WHERE owner LIKE 'codex:%' AND push_status='pending' ORDER BY finished,rowid LIMIT 20").all().map(decode);
    },
    pushState(id, previous, state) {
      return stmt('UPDATE tasks SET push_status=? WHERE id=? AND push_status=?').run(state, id, previous).changes === 1;
    }
  };
}
