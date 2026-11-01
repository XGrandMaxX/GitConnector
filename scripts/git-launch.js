'use strict';
const fs = require('fs'), path = require('path');
function state(stat, error) {
  if (!error) return stat.isDirectory() ? 'directory' : 'file';
  return ['ENOENT', 'ENOTDIR'].includes(error.code) ? 'missing' : 'unavailable';
}
function message(repo, executable, command) {
  if (repo !== 'directory') return repo === 'missing' ?
    'Git could not run (ENOENT): the repository folder is missing. Reopen the project from its current location.' :
    'Git could not run (ENOENT): the repository folder is unavailable.';
  if (!path.isAbsolute(command)) return 'Git could not run (ENOENT): Git is unavailable through PATH.';
  if (executable === 'missing') return 'Git could not run (ENOENT): the configured Git executable is missing. Reinstall GitConnector to restore its bundled Git.';
  return 'Git could not run (ENOENT): the executable could not be started. Check installation and access to the project.';
}
function diagnoseSync(error, cwd, command) {
  if (error?.code !== 'ENOENT') return '';
  const inspect = file => { try { return state(fs.statSync(file)); } catch (e) { return state(null, e); } };
  const repo = inspect(cwd);
  return message(repo, repo === 'directory' && path.isAbsolute(command) ? inspect(command) : null, command);
}
async function diagnose(error, cwd, command) {
  if (error?.code !== 'ENOENT') return '';
  const inspect = async file => { try { return state(await fs.promises.stat(file)); } catch (e) { return state(null, e); } };
  const repo = await inspect(cwd);
  return message(repo, repo === 'directory' && path.isAbsolute(command) ? await inspect(command) : null, command);
}
module.exports = { diagnose, diagnoseSync };
