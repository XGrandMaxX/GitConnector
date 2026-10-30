'use strict';

const fs = require('fs').promises;
const path = require('path');
const crypto = require('crypto');
const OID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const HOOK_LIMIT = 4096;
// Exact generated stock pre-push template, verified against Git LFS 3.7 and 3.8.
// Normalize only Windows line endings; arbitrary wrappers/custom policy hooks fall back.
const STOCK_LFS_HOOK_SHA256 = 'a52d0510d0f8c75e27852156ec6f7791f0d8ed65fc58fcc368dd1de0a60a1d74';

async function readBounded(file) {
  const handle = await fs.open(file, 'r');
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > HOOK_LIMIT) return null;
    const buffer = Buffer.alloc(HOOK_LIMIT + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    return bytesRead > HOOK_LIMIT ? null : buffer.subarray(0, bytesRead);
  } finally { await handle.close(); }
}

function createPushPlan({ runGit, readFile = readBounded, lstat = value => fs.lstat(value), realpath = value => fs.realpath(value) } = {}) {
  return {
    async plan(repo, opts = {}, { source, urls } = {}) {
      const proof = opts.lfsProof, destination = opts.remoteBranch || opts.branch;
      if (proof?.lfsObjectsVerified !== true || !OID.test(source || '') || source !== proof.source ||
          !Array.isArray(urls) || urls.length !== 1 || proof.url !== urls[0] || !proof.url ||
          /^[\x00-\x20-]|[\x00-\x1f]/.test(proof.url) || !destination ||
          opts.tags || opts.mergeRequest || opts.setUpstream || opts.force || proof.tags !== null) return null;
      const explicitTarget = path.isAbsolute(proof.url) || path.win32.isAbsolute(proof.url) ||
        /^(?:https?|ssh|git|file):\/\//i.test(proof.url) ||
        (!/^[A-Za-z]:/.test(proof.url) && /^(?:[^@\s/:]+@)?[^:\s/]+:(?!:).+/.test(proof.url));
      // A bare relative path can also be a configured remote NAME. Passing it as
      // the push repository could silently select another remote instead of the
      // original remote's local-path URL. Preserve native name handling there.
      if (!explicitTarget) return null;
      try {
        const remoteName = String(opts.remote || 'origin');
        const escaped = remoteName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const configured = await runGit(repo, ['config', '-z', '--get-regexp', '^remote\\.' + escaped + '\\.|^push\\.(followtags|recursesubmodules)$|^submodule\\.recurse$'], { readOnly: true, maxBuffer: 16384 });
        if (configured?.aborted || configured?.timedOut || (!configured?.ok && configured?.code !== 1)) return null;
        const prefix = 'remote.' + remoteName + '.';
        // An explicit URL does not inherit named-remote transport/policy settings.
        // Preserve those through the ordinary path rather than dropping a proxy,
        // custom receive-pack, mirror policy or extra push options.
        const entries = String(configured.stdout || '').split('\0');
        if (entries.at(-1) !== '') return null;
        entries.pop();
        const fetchSpecs = [];
        for (const entry of entries) {
          const separator = entry.indexOf('\n');
          const key = separator < 0 ? entry : entry.slice(0, separator);
          const value = separator < 0 ? null : entry.slice(separator + 1);
          if (['push.followtags', 'push.recursesubmodules', 'submodule.recurse'].includes(key)) {
            // A parent-repository proof cannot authorize implicit tags or a child
            // repository's LFS uploads through an inherited skip environment.
            if (value === null || !['false', 'no', 'off', '0'].includes(value.trim().toLowerCase())) return null;
          } else {
            if (!key.startsWith(prefix) || !['url', 'pushurl', 'fetch'].includes(key.slice(prefix.length))) return null;
            if (key.slice(prefix.length) === 'fetch') fetchSpecs.push(value);
          }
        }
        const trackingRef = 'refs/remotes/' + remoteName + '/' + destination;
        // Anonymous-URL pushes do not refresh named tracking refs. Expose only an
        // unambiguous standard mapping for the caller's post-verification CAS.
        if (fetchSpecs.length !== 1 || ![
          '+refs/heads/*:refs/remotes/' + remoteName + '/*',
          '+refs/heads/' + destination + ':' + trackingRef,
        ].includes(fetchSpecs[0])) return null;
        const valid = await runGit(repo, ['check-ref-format', 'refs/heads/' + destination], { readOnly: true, maxBuffer: 8192 });
        if (!valid?.ok || valid.aborted || valid.timedOut) return null;
        const location = await runGit(repo, ['rev-parse', '--path-format=absolute', '--git-path', 'hooks/pre-push'], { readOnly: true, maxBuffer: 8192 });
        if (!location?.ok || location.aborted || location.timedOut) return null;
        const hook = String(location.stdout || '').trim();
        if (!path.isAbsolute(hook) || /[\x00-\x1f]/.test(hook)) return null;
        let absent = false;
        try {
          const info = await lstat(hook);
          if (!info.isFile() || info.isSymbolicLink() || info.size > HOOK_LIMIT) return null;
          if (path.resolve(await realpath(hook)) !== path.resolve(hook)) return null;
          const contents = await readFile(hook);
          if (!Buffer.isBuffer(contents) || contents.length > HOOK_LIMIT) return null;
          const normalized = Buffer.from(contents.toString('utf8').replace(/\r\n/g, '\n'));
          if (crypto.createHash('sha256').update(normalized).digest('hex') !== STOCK_LFS_HOOK_SHA256) return null;
        } catch (error) {
          if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') return null;
          absent = true;
        }
        // Use the verified effective URL, not a remote name whose config can change
        // between inspection and native push. Only the known stock hook (or none)
        // permits that alias change; custom hooks keep the original native path.
        return { remote: proof.url, refspec: source + ':refs/heads/' + destination, trackingRef,
          env: { GIT_LFS_SKIP_PUSH: '1' }, fastPath: true, stockHook: !absent };
      } catch { return null; }
    },
  };
}

module.exports = { createPushPlan, STOCK_LFS_HOOK_SHA256, HOOK_LIMIT };
