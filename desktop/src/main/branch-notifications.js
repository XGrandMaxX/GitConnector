'use strict';

// Only named remotes of saved repositories. Never accept URLs, ref patterns,
// arbitrary Git options or service refs from the settings renderer.
function validTarget(remote, branch) {
  return typeof remote === 'string' && /^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,79}$/.test(remote) &&
    typeof branch === 'string' && branch.length <= 240 && !/[\x00-\x20\x7f~^:?*\\[]/.test(branch) &&
    !/[\u202a-\u202e\u2066-\u2069]/.test(branch) && !branch.startsWith('-') && !branch.endsWith('.') &&
    !branch.includes('..') && !branch.includes('@{') && !['HEAD','claude-connector'].includes(branch) &&
    branch.split('/').every(part => part && !part.startsWith('.') && !part.endsWith('.lock'));
}

function normalize(value) {
  const watches = [], seen = new Set();
  for (const row of Array.isArray(value?.watches) ? value.watches : []) {
    const {repo,remote,branch} = row || {};
    if (typeof repo !== 'string' || !repo || repo.length > 4096 || !validTarget(remote,branch)) continue;
    const key = JSON.stringify([repo,remote,branch]);
    if (!seen.has(key)) watches.push({repo,remote,branch});
    seen.add(key);
    if (watches.length === 256) break;
  }
  return {commits:value?.commits === true, locks:value?.locks === true, queue:value?.queue !== false,
    removed:value?.removed !== false, sound:value?.sound !== false, watches};
}

function createWatcher({settings, saved, ready, git, changed, now = Date.now}) {
  const groups = new Map();
  let timer, busy = false, stopped = false;
  function schedule() {
    clearTimeout(timer);
    if (busy || stopped || !groups.size) return;
    const next = Math.min(...Array.from(groups.values(), g => g.due));
    timer = setTimeout(tick, Math.max(1200,next-now()));
    timer.unref?.();
  }
  function refresh() {
    const cfg = settings(), next = new Map();
    if (!stopped && cfg.notifications && !cfg.offlineMode && cfg.notificationOptions.commits) {
      const projects = new Set(saved());
      for (const {repo,remote,branch} of cfg.notificationOptions.watches) {
        if (!projects.has(repo)) continue;
        const key = JSON.stringify([repo,remote]);
        if (!next.has(key)) next.set(key,{key,repo,remote,branches:[]});
        next.get(key).branches.push(branch);
      }
    }
    for (const [key,group] of groups) {
      const current = next.get(key);
      if (current && current.branches.join('\n') === group.branches.join('\n')) continue;
      groups.delete(key);
      group.controller?.abort();
    }
    for (const [key,g] of next) if (!groups.has(key)) {
      groups.set(key,{...g,tips:new Map(),own:new Map(),due:now(),failures:0});
    }
    schedule();
  }
  async function tick() {
    if (stopped || busy) return;
    const g = [...groups.values()].sort((a,b)=>a.due-b.due)[0];
    if (!g || g.due > now()) return schedule();
    busy = true;
    const {repo,remote,branches} = g;
    const live = () => groups.get(g.key) === g && saved().includes(repo) && ready(repo);
    g.controller = new AbortController();
    const opts = {readOnly:true,background:true,lowPriority:true,timeoutMs:12000,
      signal:g.controller.signal,maxBuffer:512*1024};
    try {
      g.due = now()+60000;
      if (!live()) return;
      const names = await git(repo,['remote'],opts);
      if (!names.ok || !names.stdout.split(/\r?\n/).includes(remote) || !live()) return;
      // Avoid exceeding the Windows command-line limit on large selections.
      // In that case read head IDs once and still compare only selected branches.
      const refs = branches.map(b=>'refs/heads/'+b);
      const patterns = refs.join(' ').length <= 24000 ? refs : [];
      const result = await git(repo,['ls-remote','--heads','--',remote,...patterns],opts);
      if (!live()) return;
      if (!result.ok || result.truncated) throw Error('No branch snapshot');
      const tips = new Map();
      for (const line of result.stdout.split(/\r?\n/)) {
        if (!line) continue;
        const m = /^([a-f0-9]{40}|[a-f0-9]{64})\s+refs\/heads\/(.+)$/.exec(line);
        if (!m) throw Error('Incomplete branch snapshot');
        tips.set(m[2],m[1]);
      }
      const updates = [];
      for (const branch of branches) {
        const tip = tips.get(branch), old = g.tips.get(branch);
        if (!tip) continue;
        const own = g.own.get(branch);
        if (own && own.before === tip && own.until > now()) continue;
        g.own.delete(branch);
        g.tips.set(branch,tip);
        if (old && old !== tip && own?.sha !== tip) updates.push({branch,tip});
      }
      g.failures = 0;
      if (updates.length) changed(repo,remote,updates);
    } catch {
      g.due = now()+Math.min(900000,60000 * 2 ** Math.min(4,++g.failures));
    } finally {
      g.controller = null;
      busy = false;
      schedule();
    }
  }
  function pushed(repo,remote,branch,sha) {
    const g = groups.get(JSON.stringify([repo,remote]));
    if (!g || !g.branches.includes(branch)) return;
    g.own.set(branch,{sha,before:g.tips.get(branch),until:now()+90000});
  }
  return {refresh,pushed,stop(){stopped=true;refresh();}};
}

module.exports = {createWatcher,normalize,validTarget};
