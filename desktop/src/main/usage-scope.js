'use strict';

/**
 * Deciding whether a recorded session belongs to the repository on screen.
 *
 * Every agent writes the directory it was started in; that path is the authority on which
 * project a transcript belongs to. Both readers compare it the same way, and getting this
 * wrong is not theoretical: a case-sensitive compare silently reported "no chats" for the
 * same repository spelled differently, and matching only the project root missed every
 * session started from a subfolder.
 */

/** Compare paths the way Windows does: separator-agnostic, case-insensitive, no trailing sep. */
function normPath(s) {
  return String(s || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

/** Is `cwd` the repository itself, or somewhere inside it? */
function insideRepo(cwd, repoPath) {
  const a = normPath(cwd), b = normPath(repoPath);
  return !!a && !!b && (a === b || a.startsWith(b + '/'));
}

module.exports = { normPath, insideRepo };
