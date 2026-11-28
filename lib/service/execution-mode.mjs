import { realpathSync, readFileSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';

export function executionPolicy(directory) {
  let config = {};
  try {
    config = JSON.parse(readFileSync(join(directory, 'settings.json'), 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const { defaultMode = 'headless', appRoots = [] } = config;
  if (!['app', 'headless'].includes(defaultMode) || !Array.isArray(appRoots) ||
      appRoots.some(root => typeof root !== 'string' || !isAbsolute(root))) {
    throw new Error('settings.json 的 defaultMode 或 appRoots 无效');
  }
  const roots = appRoots.map(root => realpathSync(root));
  return {
    defaultMode,
    requireApp(cwd) {
      return roots.some(root => {
        const path = relative(root, cwd);
        return !isAbsolute(path) && path !== '..' && !path.startsWith(`..${sep}`);
      });
    },
  };
}
