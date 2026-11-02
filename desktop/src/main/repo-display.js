'use strict';
const fs = require('fs').promises, path = require('path');
async function smallText(file, max = 131072) {
  const fd = await fs.open(file, 'r');
  try { const st = await fd.stat(); if (!st.isFile() || st.size > max) return '';
    return await fd.readFile('utf8'); } finally { await fd.close(); }
}
async function describe(repo) {
  try {
    let dir = path.join(repo, '.git');
    const dot = await fs.stat(dir);
    if (dot.isFile()) {
      const match = /^gitdir:\s*(.+)$/im.exec(await smallText(dir, 4096));
      if (!match) return { exists: false, host: null };
      dir = path.resolve(repo, match[1].trim());
    } else if (!dot.isDirectory()) return { exists: false, host: null };
    let common = dir;
    try { const rel = (await smallText(path.join(dir, 'commondir'), 4096)).trim(); if (rel) common = path.resolve(dir, rel); } catch {}
    let exists = false;
    for (const candidate of new Set([dir, common])) {
      try { if ((await fs.stat(path.join(candidate, 'HEAD'))).isFile()) { exists = true; break; } } catch {}
    }
    let host = null;
    try {
      const text = await smallText(path.join(common, 'config'));
      const section = /\[remote\s+"origin"\]([\s\S]*?)(?=\n\s*\[|$)/i.exec(text);
      const url = section && /^\s*url\s*=\s*(.*?)\s*$/im.exec(section[1]);
      const low = String(url?.[1] || '').toLowerCase();
      host = !low ? null : low.includes('github') ? 'github' : low.includes('gitlab') ? 'gitlab' : low.includes('bitbucket') ? 'bitbucket' : 'git';
    } catch {}
    return { exists, host };
  } catch { return { exists: false, host: null }; }
}
module.exports = { describe };
