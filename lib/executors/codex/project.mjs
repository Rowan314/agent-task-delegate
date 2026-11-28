import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export function findProject(codexHome, cwd) {
  const db = new DatabaseSync(join(codexHome, '.codex-global-state.sqlite'), { readOnly: true });
  try {
    const row = db.prepare("SELECT value FROM settings WHERE scope='global' AND key='local-projects'").get();
    const projects = JSON.parse(row?.value ?? '{}');
    const match = Object.entries(projects).filter(([, project]) => project.rootPaths?.some(path => {
      try { return realpathSync(path) === cwd; } catch { return false; }
    }));
    if (match.length !== 1) throw new Error('在 Codex App 中找不到唯一匹配的本地项目，请检查项目目录');
    return match[0][0];
  } finally {
    db.close();
  }
}
