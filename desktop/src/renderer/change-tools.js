'use strict';

// Pure, constant-size tables: no file reads, per-path cache, watchers or timers.
(function (root) {
  const set = text => new Set(text.split(' '));
  const code = set('cs csx bsl os 1c c cc cpp cxx h hh hpp hxx inl m mm java kt kts scala groovy clj cljs js jsx mjs cjs ts tsx vue svelte astro py pyw pyi rb rake php phtml go rs swift dart lua luau pl pm r R jl ex exs erl hrl fs fsx fsi vb vbs pas pp d ada adb ads asm s sh bash zsh fish ps1 psm1 psd1 bat cmd sql graphql gql proto html htm css scss sass less shader hlsl glsl cg cginc compute vert frag wgsl gd gdx v sol vhd vhdl sv svh tcl raku nim zig cr elm ml mli hs lhs lisp el scm cl cob cbl f for f90 f95 ipynb');
  const assets = set('unity prefab asset mat anim controller overridecontroller playables shadergraph shadervariants rendertexture terrainlayer lighting guiskin mixer physicsmaterial physicmaterial physicsmaterial2d fbx obj blend gltf glb dae 3ds max ma mb wav mp3 ogg flac aiff aif m4a mp4 mov webm ttf otf woff woff2');
  const images = set('png jpg jpeg gif webp svg bmp tga tif tiff psd psb exr hdr ico avif heic');
  function matches(file, filter) {
    if (filter === 'all') return true;
    let name = String(typeof file === 'string' ? file : file.path || '').replace(/\\/g, '/').split('/').pop().toLowerCase();
    if (name.endsWith('.meta')) name = name.slice(0, -5); // Unity companion follows its source
    const ext = name.includes('.') ? name.slice(name.lastIndexOf('.') + 1) : '';
    if (filter === 'code') return code.has(ext) || ['makefile', 'dockerfile', 'rakefile', 'gemfile'].includes(name);
    return filter === 'assets' ? assets.has(ext) : filter === 'images' ? images.has(ext) : false;
  }
  function duration(ms, units = ['s', 'm', 'h']) {
    const seconds = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
    if (seconds < 60) return `${seconds}${units[0]}`;
    const minutes = Math.floor(seconds / 60) % 60;
    return (seconds >= 3600 ? `${Math.floor(seconds / 3600)}${units[2]} ` : '') + `${minutes}${units[1]} ${seconds % 60}${units[0]}`;
  }
  // Explicit actions only. Polling/model reads must not flood the status bar/log.
  const actions = set('stage unstage commit fetch pull push inspectLargePush prepareLargePush run apply applyLines discard undoDiscard recoverIndexLock writeWorkingFile stashPush stashRestore stashDrop checkout checkoutRemote createBranch deleteBranch renameBranch addRemote setRemoteUrl deleteRemoteBranch resolveConflict continueOperation abortOperation restoreParked testRemote');
  const locks = set('init claim release enqueue dequeue handoff handoffSend receive undoReceive sync forceRelease forceReleaseOwner renameOwner rulesSet setConfig setIntegrationBranch announceRemoteMove clearRemoteMove');
  function action(channel) {
    const [family, name] = String(channel).split(':');
    return family === 'git' ? actions.has(name) : family === 'lock' ? locks.has(name) : family === 'hidden' ? ['hide', 'unhide', 'remove', 'ignore'].includes(name) : family === 'hooks' ? ['install', 'uninstall', 'optOut'].includes(name) : false;
  }
  function actionFailed(channel, response) {
    const result = response?.ok ? response.data : response;
    return !response?.ok || result?.ok === false || (channel === 'lock:sync' && result?.synchronized === false);
  }
  const api = { matches, duration, action, actionFailed };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.changeTools = api;
})(typeof window === 'undefined' ? globalThis : window);
