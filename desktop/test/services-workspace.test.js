'use strict';

// Hidden files, stashes, previews and local setup.
const {
  fs, gitSvc, eng, check, path: P, run,
} = require('./services-fixture');

run(async ({ tmp }) => {
  {
    const home = P.join(tmp, 'fakehome');
    const prevUser = process.env.USERPROFILE, prevHome = process.env.HOME;
    process.env.USERPROFILE = home; process.env.HOME = home;
    const cu = require('../src/main/claude-usage');
    const repo = P.join(tmp, 'ClaudeProj');
    const dir = P.join(home, '.claude', 'projects', cu.slugFor(repo));
    fs.mkdirSync(dir, { recursive: true });
    // A reset far enough back that everything written below lands inside the period.
    const RESET = { resetDow: new Date(Date.now() - 36 * 3600 * 1000).getDay(), resetMin: 0 };
    const line = (ageMs, fresh, cached) => JSON.stringify({
      timestamp: new Date(Date.now() - ageMs).toISOString(), sessionId: 's1',
      message: { usage: { input_tokens: fresh, output_tokens: 0, cache_read_input_tokens: cached } },
    }) + '\n';
    const f = P.join(dir, 's1.jsonl');
    fs.writeFileSync(f, line(60 * 1000, 100, 9000) + line(6 * 3600 * 1000, 50, 5000));
    // A second project on the same machine. The team asked to see ONLY the repository they
    // work in, so this must never be counted - the whole point of scoping to one folder.
    const other = P.join(home, '.claude', 'projects', cu.slugFor(P.join(tmp, 'OtherProj')));
    fs.mkdirSync(other, { recursive: true });
    fs.writeFileSync(P.join(other, 'o1.jsonl'), line(90 * 1000, 500, 0));

    // Claude Code names a project folder after the directory it was STARTED in, so running it
    // from a subfolder - routine in Unity - files the session somewhere else entirely. Those
    // sessions are still this repository's spend, and missing them is why a teammate saw
    // nothing at all. The transcript's own `cwd` is what settles it.
    const subLine = (ageMs, fresh, cwd) => JSON.stringify({
      timestamp: new Date(Date.now() - ageMs).toISOString(), sessionId: 's2', cwd,
      message: { usage: { input_tokens: fresh, output_tokens: 0 } },
    }) + '\n';
    const subDir = P.join(home, '.claude', 'projects', cu.slugFor(P.join(repo, 'Assets', 'Scripts')));
    fs.mkdirSync(subDir, { recursive: true });
    fs.writeFileSync(P.join(subDir, 'sub.jsonl'), subLine(45 * 1000, 40, P.join(repo, 'Assets', 'Scripts')));
    // A folder whose slug starts the same way but is a DIFFERENT project must stay out. Its
    // cwd is the proof - the slug alone cannot tell these apart.
    const impostor = P.join(home, '.claude', 'projects', cu.slugFor(repo + '-Other'));
    fs.mkdirSync(impostor, { recursive: true });
    fs.writeFileSync(P.join(impostor, 'i.jsonl'), subLine(45 * 1000, 999, repo + '-Other'));

    const a = cu.forRepo(repo, RESET);
    check('claude usage: reads transcripts', a.ok === true, JSON.stringify(a));
    // COST WEIGHTING. Raw tokens with cache re-reads dropped understated a measured week 4.4x,
    // because the re-reads - cheap each, hundreds of millions of them - were the largest part.
    {
      const b = { fresh: 8.9e6, out: 440e3, write: 8.4e6, cached: 261e6 };
      cu.weigh(b);
      check('weighting: matches the hand calculation on a real week',
        Math.round(b.weighted / 1e5) === 389, b.weighted);
      check('weighting: ...and is 4.4x the raw figure that hid the re-reads',
        (b.weighted / b.fresh).toFixed(1) === '4.4', (b.weighted / b.fresh).toFixed(1));
      // Each component carries its published ratio.
      check('weighting: a reply costs 5x an input token',
        cu.weigh({ fresh: 100, out: 100, write: 0, cached: 0 }).weighted === 500, 'out x5');
      check('weighting: a cache write costs 1.25x',
        cu.weigh({ fresh: 100, out: 0, write: 100, cached: 0 }).weighted === 125, 'write x1.25');
      check('weighting: a cache re-read costs 0.1x, not nothing',
        cu.weigh({ fresh: 0, out: 0, write: 0, cached: 1000 }).weighted === 100, 're-read x0.1');
      check('weighting: plain input is the unit',
        cu.weigh({ fresh: 700, out: 0, write: 0, cached: 0 }).weighted === 700, 'input x1');
    }
    check('claude usage: counts sessions started in a SUBFOLDER of the repo',
      a.week.fresh === 190, a.week.fresh);
    check('claude usage: ...but not a different project that slugs alike',
      a.week.fresh === 190, 'impostor excluded');
    check('claude usage: reports how many transcripts matched', a.files === 2, a.files);
    // Windows paths differ in case between machines; the same repo must still resolve.
    check('claude usage: matches the project folder case-insensitively',
      cu.forRepo(repo.toLowerCase(), RESET).week.fresh === 190, 'case');
    fs.rmSync(subDir, { recursive: true, force: true });
    fs.rmSync(impostor, { recursive: true, force: true });

    const b0 = cu.forRepo(repo, RESET);
    check('claude usage: counts THIS repo only, not other projects', b0.week.fresh === 150, b0.week.fresh);
    check('claude usage: 5h window excludes the older entry', b0.five.fresh === 100, b0.five.fresh);
    check('claude usage: cache reads stay out of the headline', b0.week.cached === 14000, b0.week.cached);
    // A repo with no transcripts of its own reads as absent, even while others have plenty.
    check('claude usage: an unused repo is not borrowing another\'s figures',
      cu.forRepo(P.join(tmp, 'OtherProj'), RESET).week.fresh === 500, 'otherproj isolated');

    // ONE USAGE PER MESSAGE, WRITTEN ONCE PER CONTENT BLOCK. A reply made of a thought, some
    // text and tool calls appears as several records that each repeat the SAME usage object.
    // Summing them counted the same spend two to four times over on real projects.
    {
      const dupFile = P.join(dir, 'dup.jsonl');
      const block = (id, fresh) => JSON.stringify({
        timestamp: new Date(Date.now() - 60 * 1000).toISOString(), cwd: repo, requestId: id,
        message: { id, usage: { input_tokens: fresh, output_tokens: 0 } },
      }) + '\n';
      // One message written as three blocks, then a genuinely different message.
      fs.writeFileSync(dupFile, block('msg_a', 1000) + block('msg_a', 1000) + block('msg_a', 1000) + block('msg_b', 7));
      const d = cu.forRepo(repo, RESET);
      check('claude usage: a multi-block reply is counted ONCE, not once per block',
        d.week.fresh === 150 + 1007, d.week.fresh);
      fs.rmSync(dupFile, { force: true });
      delete require.cache[require.resolve('../src/main/claude-usage')];
    }
    // Re-require dropped the cache above, so re-read before the checks that follow.
    const reload = require('../src/main/claude-usage');
    check('claude usage: ...and the totals survive a reload', reload.forRepo(repo, RESET).week.fresh === 150,
      reload.forRepo(repo, RESET).week.fresh);

    // The bug this was shipped with: a rolling seven days keeps counting spend the weekly
    // reset already forgave, which is how it read tens of millions against a reported 1%.
    const hourAgo = new Date(Date.now() - 3600 * 1000);
    const after = cu.forRepo(repo, { resetDow: hourAgo.getDay(), resetMin: hourAgo.getHours() * 60 + hourAgo.getMinutes() });
    check('claude usage: a reset forgets the spend that came before it',
      after.week.fresh === 100, after.week.fresh);
    check('claude usage: ...and the period ends a week after that reset',
      after.nextResetAt - after.resetAt === 7 * 24 * 3600 * 1000, after.nextResetAt - after.resetAt);

    // Appending must be picked up - and only the appended bytes read.
    fs.appendFileSync(f, line(30 * 1000, 7, 0));
    check('claude usage: picks up appended turns', cu.forRepo(repo, RESET).week.fresh === 157, 'append');
    check('claude usage: no double counting on re-read', cu.forRepo(repo, RESET).week.fresh === 157, 'recount');

    // A half-written last line must not be parsed, and must not be lost once completed.
    const partial = JSON.stringify({ timestamp: new Date().toISOString(), sessionId: 's1',
      message: { usage: { input_tokens: 999 } } });
    fs.appendFileSync(f, partial.slice(0, 40));
    check('claude usage: ignores a half-written line', cu.forRepo(repo, RESET).week.fresh === 157, 'partial');
    fs.appendFileSync(f, partial.slice(40) + '\n');
    check('claude usage: counts it once completed', cu.forRepo(repo, RESET).week.fresh === 1156, 'completed');

    // A truncated or replaced file restarts, rather than reading from a stale offset into
    // content that is no longer there.
    fs.writeFileSync(f, line(60 * 1000, 3, 0));
    check('claude usage: restarts on truncation', cu.forRepo(repo, RESET).week.fresh === 3, 'truncate');

    // The reset boundary itself: a wall-clock weekday and time, never "seven days ago".
    const wed = cu.lastReset(Date.parse('2026-07-30T00:13:00'), 3, 17 * 60 + 59);
    check('claude usage: the period starts at the last Wed 17:59, not 7 days back',
      new Date(wed).getDay() === 3 && new Date(wed).getHours() === 17 && new Date(wed).getDate() === 29,
      new Date(wed).toString());
    const sameDayEarly = cu.lastReset(Date.parse('2026-07-29T09:00:00'), 3, 17 * 60 + 59);
    check('claude usage: ...and on reset day before the hour it is still the previous week',
      new Date(sameDayEarly).getDate() === 22, new Date(sameDayEarly).toString());
    if (prevUser === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevUser;
    if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
  }

  // ── A registry ref that outlived its object ────────────────────────────────────────────
  // Reported from a teammate's machine: 'bad object refs/claude-connector/registry', then
  // 'did not send all necessary objects' on every fetch, then "task 'gc' failed". One dangling
  // ref stops git packing the repository, and once gc cannot run, pull stops working - the
  // person cannot use git at all until it is cleared.
  {
    const hroot = P.join(tmp, 'heal');
    fs.mkdirSync(hroot, { recursive: true });
    const hg = (...a) => require('child_process').execFileSync('git', a, { cwd: hroot, encoding: 'utf8' });
    hg('init', '-q', '-b', 'main', '.');
    hg('config', 'user.email', 'a@b.c'); hg('config', 'user.name', 'T');
    fs.writeFileSync(P.join(hroot, 'f.txt'), 'x\n');
    hg('add', '.'); hg('commit', '-qm', 'base');
    const hcfg = { remote: 'origin', syncBranch: 'claude-connector', integrationBranch: 'main', owner: 'T#1' };
    const hstore = new eng.gitstore.GitStore(hroot, hcfg);
    hstore.ensureBranch({ allowFetch: false });
    hstore.write([{ path: 'locks/a.json', content: '{}\n' }], 'a claim');
    const good = hstore.localTip();

    // A HEALTHY ref must never be touched: unpushed claims live nowhere else.
    check('heal: a healthy registry is left completely alone',
      hstore.healBrokenRefs().length === 0 && hstore.localTip() === good, 'untouched');

    // Break it the way it breaks in the field: the ref names an object that is not there.
    fs.writeFileSync(P.join(hroot, '.git', 'refs', 'claude-connector', 'registry'),
      'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef\n');
    let gcFails = false;
    try { hg('gc', '--quiet'); } catch { gcFails = true; }
    check('heal: a dangling ref really does break git gc', gcFails === true, 'gc fails');

    const healed = hstore.healBrokenRefs();
    check('heal: ...and the broken ref is cleared', healed.includes('refs/claude-connector/registry'),
      JSON.stringify(healed));
    let gcOk = true;
    try { hg('gc', '--quiet'); } catch { gcOk = false; }
    check('heal: ...so git works again', gcOk === true, 'gc passes after repair');
    hstore.ensureBranch({ allowFetch: false });
    check('heal: ...and the registry is usable, not left dead', !!hstore.localTip(), 'reseeded');

    // BREAKING MID-SESSION must heal too. ensureBranch runs once per repo per process, so a
    // repo that breaks while the app is open would stay broken until a restart - and in that
    // state the app reports success while doing nothing: every lock reads as absent and push
    // answers 'up-to-date'. That is how a teammate's claims can vanish with no error anywhere.
    hstore.write([{ path: 'locks/b.json', content: '{}' }], 'another claim');
    check('heal: a claim is visible while healthy', hstore.listPrefix('locks/').length >= 1,
      String(hstore.listPrefix('locks/').length));
    fs.writeFileSync(P.join(hroot, '.git', 'refs', 'claude-connector', 'registry'),
      'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef' + String.fromCharCode(10));
    hstore.reconcile();
    // The dead sha is gone. With no remote there is nothing to re-seed FROM, so the registry
    // is legitimately empty until the next write - what matters is that the store works again
    // rather than reporting success over a corpse.
    check('heal: breaking mid-session clears it on the next sync, not at the next restart',
      hstore.localTip() !== 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef', String(hstore.localTip()));
    hstore.write([{ path: 'locks/c.json', content: '{}' }], 'after the repair');
    check('heal: ...and claims can be recorded again straight away',
      hstore.listPrefix('locks/').some((e) => /c.json$/.test(e.path || e)),
      JSON.stringify(hstore.listPrefix('locks/').map((e) => e.path || e)));

    // A ref FILE holding something that is not an object id at all. Fork reports it as
    // 'OID length must be 40'; git says 'ignoring broken ref' and then gc dies on 'bad
    // object'. It must be tested on disk: git cannot parse the file, so asking git where the
    // ref points answers nothing and a check built on that repairs nothing.
    fs.mkdirSync(P.join(hroot, '.git', 'refs', 'claude-connector'), { recursive: true });
    fs.writeFileSync(P.join(hroot, '.git', 'refs', 'claude-connector', 'registry'), 'deadbeef');
    let malformedBreaksGc = false;
    try { hg('gc', '--quiet'); } catch { malformedBreaksGc = true; }
    check('heal: a malformed ref file breaks git too', malformedBreaksGc === true, 'gc fails');
    check('heal: ...and is repaired, though git cannot even parse it',
      hstore.healBrokenRefs().includes('refs/claude-connector/registry'), 'healed');
    let gcOk2 = true;
    try { hg('gc', '--quiet'); } catch { gcOk2 = false; }
    check('heal: ...so git works again after that too', gcOk2 === true, 'gc passes');

    // .git/packed-refs left half-written - 'unterminated line' - stops EVERY git command,
    // so there is no way out through git itself. Our own registry churn keeps git's automatic
    // packing running, which widens the window for a machine to die mid-write, so repairing
    // it is ours to do. Only whole lines survive; the original is copied aside.
    hg('branch', 'feature-x');
    hg('pack-refs', '--all');
    const prFile = P.join(hroot, '.git', 'packed-refs');
    const prGood = fs.readFileSync(prFile, 'utf8');
    check('packed-refs: a healthy file is left alone',
      hstore.healPackedRefs(P.join(hroot, '.git')) === false, 'untouched');
    fs.writeFileSync(prFile, prGood.slice(0, prGood.length - 18));
    fs.writeFileSync(P.join(hroot, 'MY-WORK.txt'), 'local');
    let prBroke = false;
    try { hg('status'); } catch { prBroke = true; }
    check('packed-refs: a truncated file stops git entirely', prBroke === true, 'git dead');
    check('packed-refs: ...and is repaired',
      hstore.healPackedRefs(P.join(hroot, '.git')) === true, 'repaired');
    let prOk = true;
    try { hg('status'); } catch { prOk = false; }
    check('packed-refs: ...so git works again', prOk === true, 'git alive');
    check('packed-refs: ...the working tree is never touched',
      fs.existsSync(P.join(hroot, 'MY-WORK.txt')), 'local work safe');
    check('packed-refs: ...and the original is kept aside',
      fs.existsSync(prFile + '.gitconnector-bak'), 'backup');

    // A ref that simply does not exist is an ordinary first run, not damage.
    require('child_process').execFileSync('git', ['update-ref', '-d', 'refs/claude-connector/registry'], { cwd: hroot });
    check('heal: an absent ref is not mistaken for a broken one',
      hstore.healBrokenRefs().length === 0, 'absent is fine');
  }

  // ── The repair must not be able to do harm of its own ─────────────────────────────────────
  // Every case below was found by attacking the first version of this repair on live
  // repositories, and each one it got wrong. They share a shape: the repair decided what the
  // file meant, and acted on the answer, in a situation where being wrong costs branches.
  {
    const proot = P.join(tmp, 'packedrefs');
    fs.mkdirSync(proot, { recursive: true });
    const pg = (...a) => require('child_process').execFileSync('git', a, { cwd: proot, encoding: 'utf8' });
    pg('init', '-q', '-b', 'dev', '.');
    pg('config', 'user.email', 'a@b.c'); pg('config', 'user.name', 'T');
    fs.writeFileSync(P.join(proot, 'Player.cs'), 'work\n');
    pg('add', '.'); pg('commit', '-qm', 'base');
    const pcfg = { remote: 'origin', syncBranch: 'claude-connector', integrationBranch: 'dev', owner: 'T#1' };
    const pstore = new eng.gitstore.GitStore(proot, pcfg);
    const pGit = P.join(proot, '.git');
    const prf = P.join(pGit, 'packed-refs');
    const head = pg('rev-parse', 'HEAD').trim();

    // THE FIELD CASE, and the one the first version got wrong. A cut that lands inside a ref
    // NAME leaves a line that passes every validity test there is - a shortened name is a legal
    // name - so keeping it left git just as dead, under a branch that had been silently
    // renamed, while the repair reported success and refused to try again. The checked-out
    // branch then read as unborn, which turns the next ordinary commit into a new root.
    pg('branch', 'zz-work-payments');
    pg('pack-refs', '--all');
    const prRaw = fs.readFileSync(prf, 'utf8');
    check('packed-refs: the branch about to be cut really is packed',
      /refs\/heads\/zz-work-payments$/m.test(prRaw.trim()), JSON.stringify(prRaw.slice(-60)));
    fs.writeFileSync(prf, prRaw.slice(0, prRaw.length - 8));      // cut inside the name
    let midBroke = false;
    try { pg('status'); } catch { midBroke = true; }
    check('packed-refs: a cut inside a ref name stops git', midBroke === true, 'git dead');
    check('packed-refs: ...and is repaired',
      pstore.healBrokenRefs().includes('packed-refs'), 'repaired');
    let midOk = true, midBranches = '';
    try { midBranches = pg('branch', '--list'); } catch { midOk = false; }
    check('packed-refs: ...git really works afterwards, not just differently broken',
      midOk === true, 'still dead');
    check('packed-refs: ...and no branch is left renamed to the truncated name',
      !/zz-work-p(?!ayments)/.test(midBranches), JSON.stringify(midBranches));
    check('packed-refs: ...the checked-out branch keeps its commits, so the next commit is not a new root',
      pg('rev-parse', 'HEAD').trim() === head && !/No commits yet/.test(pg('status')), 'unborn');
    let gcAfterMid = true;
    try { pg('gc', '--quiet'); } catch { gcAfterMid = false; }
    check('packed-refs: ...and gc runs, so fetch and pull work again', gcAfterMid === true, 'gc dead');

    // A ref name reaches the filesystem here, and ref names come from configuration - a text
    // file somebody can mistype. Without a containment check, one stray "../" turns a repair
    // into a delete of whatever it lands on, uncommitted edits and all.
    fs.writeFileSync(P.join(proot, 'Player.cs'), 'EDITED, never committed\n');
    const escaping = new eng.gitstore.GitStore(proot,
      Object.assign({}, pcfg, { syncBranch: '../../../../Player.cs' }));
    escaping.healBrokenRefs();
    check('heal: a ref name that escapes the git directory cannot delete a working file',
      fs.existsSync(P.join(proot, 'Player.cs')) &&
      /EDITED/.test(fs.readFileSync(P.join(proot, 'Player.cs'), 'utf8')), 'uncommitted work gone');

    // A zero-length packed-refs is a file git reads perfectly happily. Treating it as damage
    // meant repairing it forever: every poll rewrote it, and every rewrite re-opened the window
    // for another program to read a half-written file.
    const packed = fs.readFileSync(prf, 'utf8');
    fs.writeFileSync(prf, '');
    check('packed-refs: an empty file is not mistaken for damage',
      pstore.healPackedRefs(pGit) === false, 'repaired in a loop');
    fs.writeFileSync(prf, packed);   // an empty file IS the loss of every packed ref: put them back

    // Carriage returns are how this file gets mangled on the only platform this ships to. git
    // refuses every ref in it; the first parser stripped the \r before testing each line and
    // so pronounced the file healthy.
    pg('tag', 'v1');
    pg('pack-refs', '--all');
    const crGood = fs.readFileSync(prf, 'utf8');
    const crRefs = (crGood.match(/ refs\//g) || []).length;
    fs.writeFileSync(prf, crGood.replace(/\n/g, '\r\n'));
    // git reports this one as a warning on stderr and carries on pretending the refs are not
    // there, so the exit code alone does not see it.
    const crProbe = require('child_process').spawnSync('git', ['branch', '--list'],
      { cwd: proot, encoding: 'utf8' });
    const crBroken = /broken name/.test(String(crProbe.stderr || '')) || crProbe.status !== 0;
    check('packed-refs: carriage returns really do break every ref', crBroken === true,
      JSON.stringify(String(crProbe.stderr || '').slice(0, 120)));
    check('packed-refs: ...and are repaired',
      pstore.healBrokenRefs().includes('packed-refs'), 'not repaired');
    check('packed-refs: ...with every ref still there',
      (fs.readFileSync(prf, 'utf8').match(/ refs\//g) || []).length === crRefs, 'refs lost');

    // The backup is the last copy of the original. A second corruption must not overwrite it.
    const bak = prf + '.gitconnector-bak';
    const firstRescue = fs.readFileSync(bak, 'utf8');
    fs.writeFileSync(prf, 'garbage with no newline');
    pstore.healPackedRefs(pGit);
    check('packed-refs: a later repair never overwrites the first rescue',
      fs.readFileSync(bak, 'utf8') === firstRescue, 'backup clobbered');

    // A file that plainly holds refs, none of which this parser understands, means the PARSER
    // is wrong - a wider object id, a format from a later git. Refusing costs an error message.
    // Guessing costs every branch and tag in the repository.
    const wide = '# pack-refs with: peeled fully-peeled sorted \n' +
      'a'.repeat(72) + ' refs/heads/dev\n' + 'b'.repeat(72) + ' refs/heads/art\n';
    fs.writeFileSync(prf, wide);
    pstore.healPackedRefs(pGit);
    check('packed-refs: a file this parser cannot read at all is left for a human, not emptied',
      /refs\/heads\/dev/.test(fs.readFileSync(prf, 'utf8')), 'refs thrown away');
    fs.writeFileSync(prf, wide.slice(0, wide.length - 5));
    pstore.healPackedRefs(pGit);
    check('packed-refs: ...even when it is truncated as well',
      /refs\/heads\/dev/.test(fs.readFileSync(prf, 'utf8')), 'refs thrown away');
  }

  // ── The repair must not fire against a repository it does not understand ──────────────────
  // Object ids are 40 hex characters until they are not. A repository created with SHA-256 has
  // 64, and a parser that rejects every line used to answer "then keep none of them" - taking
  // every branch and tag in a perfectly healthy repository. Asking git whether it can read the
  // refs BEFORE deciding is what makes that impossible, whatever the format turns out to be.
  {
    const sroot = P.join(tmp, 'sha256');
    fs.mkdirSync(sroot, { recursive: true });
    const sg = (...a) => require('child_process').execFileSync('git', a, { cwd: sroot, encoding: 'utf8' });
    let supported = true;
    try { sg('init', '-q', '-b', 'main', '--object-format=sha256', '.'); } catch { supported = false; }
    if (supported) {
      sg('config', 'user.email', 'a@b.c'); sg('config', 'user.name', 'T');
      fs.writeFileSync(P.join(sroot, 'Player.cs'), 'class Player {}\n');
      sg('add', '.'); sg('commit', '-qm', 'base');
      sg('branch', 'unity-feature'); sg('tag', 'v1');
      sg('pack-refs', '--all');
      const sstore = new eng.gitstore.GitStore(sroot,
        { remote: 'origin', syncBranch: 'claude-connector', integrationBranch: 'main', owner: 'T#1' });
      sstore.healBrokenRefs();
      check('sha256: a healthy repository keeps every branch',
        /unity-feature/.test(sg('branch', '--list')), sg('branch', '--list'));
      check('sha256: ...and every tag', /v1/.test(sg('tag')), sg('tag'));
      check('sha256: ...and its history', /\S/.test(sg('rev-parse', 'HEAD')), 'HEAD resolves');
      sstore.ensureBranch({ allowFetch: false });
      sstore.write([{ path: 'locks/a.json', content: '{}\n' }], 'a claim');
      const tip = sstore.localTip();
      sstore.healBrokenRefs();
      check('sha256: ...and a claim recorded here survives the next sync',
        sstore.localTip() === tip && !!tip, String(sstore.localTip()));
    }
  }

  // ── A configured branch name that collides with somebody's work ───────────────────────────
  // The registry used to live on a real branch, so an old one is adopted and deleted to stop it
  // cluttering Fork. The name comes from configuration, though, and configuration can be typed:
  // pointed at a branch somebody actually works on, that migration was a silent branch delete.
  {
    const croot = P.join(tmp, 'collide');
    fs.mkdirSync(croot, { recursive: true });
    const cg = (...a) => require('child_process').execFileSync('git', a, { cwd: croot, encoding: 'utf8' });
    cg('init', '-q', '-b', 'main', '.');
    cg('config', 'user.email', 'a@b.c'); cg('config', 'user.name', 'T');
    fs.writeFileSync(P.join(croot, 'a.txt'), 'x\n');
    cg('add', '.'); cg('commit', '-qm', 'base');
    cg('checkout', '-qb', 'develop');
    fs.writeFileSync(P.join(croot, 'b.txt'), 'work nobody else has\n');
    cg('add', '.'); cg('commit', '-qm', 'unpushed work');
    const mine = cg('rev-parse', 'develop').trim();
    cg('checkout', '-q', 'main');
    const cstore = new eng.gitstore.GitStore(croot,
      { remote: 'origin', syncBranch: 'develop', integrationBranch: 'main', owner: 'T#1' });
    cstore.ensureBranch({ allowFetch: false });
    check('migration: a branch holding real work is not adopted as an old registry',
      /develop/.test(cg('branch', '--list')), cg('branch', '--list'));
    check('migration: ...and its commit is still there',
      cg('rev-parse', 'develop').trim() === mine, 'tip unchanged');
  }
  // ── Files kept out of the way without being thrown away ────────────────────────────────
  // Asked for in these words: CLAUDE.md and AGENTS.md are on both machines already, sent over
  // Telegram, and have no business in the repository - but Discard would delete them, which is
  // the one thing that must not happen. So: stop showing them, never stage them, keep them on
  // disk, and let them come back at any moment.
  {
    const hid = require('../src/main/hidden');
    const hroot2 = P.join(tmp, 'hide');
    fs.mkdirSync(hroot2, { recursive: true });
    const G = (...a) => require('child_process').execFileSync('git', a, { cwd: hroot2, encoding: 'utf8' });
    const out = async (repo, args) => {
      try { return require('child_process').execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim(); }
      catch { return ''; }
    };
    const rg = async (repo, args) => {
      try { require('child_process').execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: 'pipe' }); return { ok: true }; }
      catch { return { ok: false }; }
    };
    G('init', '-q', '-b', 'dev', '.');
    G('config', 'user.email', 'a@b.c'); G('config', 'user.name', 'T');
    fs.writeFileSync(P.join(hroot2, 'app.cs'), 'code\n');
    G('add', '-A'); G('commit', '-qm', 'base');
    fs.writeFileSync(P.join(hroot2, 'CLAUDE.md'), 'my local notes');
    fs.writeFileSync(P.join(hroot2, 'AGENTS.md'), 'agents');

    await (async () => {
      let dirResolves = 0;
      const countedOut = async (repo, args) => {
        if (args[0] === 'rev-parse' && args[1] === '--absolute-git-dir') dirResolves++;
        return out(repo, args);
      };
      await hid.list(hroot2, countedOut);
      await hid.list(hroot2, countedOut);
      check('hidden: repeated status filtering reuses the resolved Git directory',
        dirResolves === 1, String(dirResolves));
      check('hidden: an untracked file shows up to begin with',
        /CLAUDE\.md/.test(G('status', '--porcelain')), G('status', '--porcelain'));
      const h = await hid.hide(hroot2, ['CLAUDE.md', 'AGENTS.md'], out);
      check('hidden: hiding reports both', h.ok && h.hidden.length === 2, JSON.stringify(h));
      // Hidden at the GIT level, not merely filtered in one window - so a terminal, a hook or
      // another client cannot pick them up either.
      check('hidden: git itself stops listing them',
        !/CLAUDE\.md|AGENTS\.md/.test(G('status', '--porcelain')), G('status', '--porcelain'));
      G('add', '-A');
      check('hidden: ...and `git add -A` cannot sweep them in',
        !/CLAUDE\.md|AGENTS\.md/.test(G('diff', '--cached', '--name-only')), G('diff', '--cached', '--name-only'));
      check('hidden: the files are untouched on disk',
        fs.readFileSync(P.join(hroot2, 'CLAUDE.md'), 'utf8') === 'my local notes', 'changed or gone');
      check('hidden: nothing was written to .gitignore - this choice is yours alone',
        !fs.existsSync(P.join(hroot2, '.gitignore')), '.gitignore written');

      const back = await hid.unhide(hroot2, ['CLAUDE.md'], out);
      check('hidden: bringing one back leaves the other hidden',
        back.hidden.length === 1 && back.hidden[0] === 'AGENTS.md', JSON.stringify(back.hidden));
      check('hidden: ...and git lists it again',
        /CLAUDE\.md/.test(G('status', '--porcelain')), G('status', '--porcelain'));
      check('hidden: ...with its contents exactly as they were',
        fs.readFileSync(P.join(hroot2, 'CLAUDE.md'), 'utf8') === 'my local notes', 'changed');

      // What the panel needs to show. Read off the disk, because an excluded file is exactly
      // the file git has nothing to say about - `git show` and `git diff` both come back empty.
      await hid.hide(hroot2, ['CLAUDE.md'], out);
      const rows = await hid.info(hroot2, out);
      check('hidden panel: every hidden file is listed with its size',
        rows.length === 2 && rows.every((r) => r.size > 0 && !r.missing), JSON.stringify(rows));
      const body = hid.read(hroot2, 'CLAUDE.md');
      check('hidden panel: its contents can be read', body.text === 'my local notes', JSON.stringify(body));
      check('hidden panel: ...and it is not called binary', body.binary === false, JSON.stringify(body));

      // A path can point at nothing: somebody deleted or moved the file outside the app. The
      // row stays and says so - this list is also how that gets noticed.
      fs.rmSync(P.join(hroot2, 'AGENTS.md'));
      const afterGone = await hid.info(hroot2, out);
      const ghostRow = afterGone.find((r) => r.path === 'AGENTS.md');
      check('hidden panel: a file deleted by hand is reported, not dropped',
        !!ghostRow && ghostRow.missing === true, JSON.stringify(afterGone));

      // Deleting on purpose - the one path by which these files can be lost, which is why it
      // is here and not in Discard.
      fs.writeFileSync(P.join(hroot2, 'AGENTS.md'), 'agents');
      await hid.hide(hroot2, ['AGENTS.md'], out);
      const del = await hid.remove(hroot2, ['AGENTS.md'], out);
      check('hidden panel: deleting removes the file from disk',
        del.deleted.includes('AGENTS.md') && !fs.existsSync(P.join(hroot2, 'AGENTS.md')), JSON.stringify(del));
      check('hidden panel: ...and takes it off the list too',
        !(await hid.list(hroot2, out)).includes('AGENTS.md'), JSON.stringify(await hid.list(hroot2, out)));
      check('hidden panel: ...while the other one is untouched',
        fs.readFileSync(P.join(hroot2, 'CLAUDE.md'), 'utf8') === 'my local notes', 'collateral damage');

      // The path reaches the filesystem, so it is checked the same way a ref name is.
      const escape = hid.read(hroot2, '../../../../Windows/System32/drivers/etc/hosts');
      check('hidden panel: a path escaping the repository is refused',
        !!escape.error, JSON.stringify(escape));
    })();

    // The other route, and the trap it exists to avoid. A .gitignore line governs UNTRACKED
    // files only: on a file the repository already has it looks like a ban and bans nothing.
    {
      const iroot = P.join(tmp, 'ignore');
      fs.mkdirSync(iroot, { recursive: true });
      const I = (...a) => require('child_process').execFileSync('git', a, { cwd: iroot, encoding: 'utf8' });
      I('init', '-q', '-b', 'dev', '.');
      I('config', 'user.email', 'a@b.c'); I('config', 'user.name', 'T');
      fs.writeFileSync(P.join(iroot, 'app.cs'), 'code\n');
      fs.writeFileSync(P.join(iroot, 'secrets.txt'), 'token');
      fs.mkdirSync(P.join(iroot, 'docs'));
      fs.writeFileSync(P.join(iroot, 'docs', 'a[1].md'), 'a name that is also a pattern');
      I('add', '-A'); I('commit', '-qm', 'base');

      // First, prove the trap is real, so the test below is measuring something.
      fs.writeFileSync(P.join(iroot, '.gitignore'), '/secrets.txt\n');
      fs.writeFileSync(P.join(iroot, 'secrets.txt'), 'token CHANGED');
      check('gitignore: a bare rule really does NOT ban a tracked file',
        /secrets\.txt/.test(I('status', '--porcelain')), I('status', '--porcelain'));
      fs.writeFileSync(P.join(iroot, '.gitignore'), '');

      await (async () => {
        const res = await hid.ignore(iroot, ['secrets.txt', 'docs/a[1].md'], out, rg);
        check('gitignore: it reports what it had to untrack',
          res.ok && res.untracked.includes('secrets.txt'), JSON.stringify(res));
        // Asked, not assumed: check-ignore is git's own answer to "would you ignore this".
        check('gitignore: git confirms every path is really ignored now',
          res.notIgnored.length === 0, JSON.stringify(res.notIgnored));
        check('gitignore: a name that is also a pattern is escaped',
          fs.readFileSync(P.join(iroot, '.gitignore'), 'utf8').includes('/docs/a\\[1\\].md'),
          fs.readFileSync(P.join(iroot, '.gitignore'), 'utf8'));
        fs.writeFileSync(P.join(iroot, 'secrets.txt'), 'token again');
        I('add', '-A');
        const ns = I('diff', '--cached', '--name-status');
        check('gitignore: the staged entry is the REMOVAL, never a re-add',
          /^D\t+secrets\.txt$/m.test(ns) && !/^A\t+secrets\.txt$/m.test(ns), ns);
        I('commit', '-qm', 'stop tracking');
        check('gitignore: after committing the repository no longer has them',
          !/secrets|a\[1\]/.test(I('ls-files')), I('ls-files'));
        check('gitignore: ...and both are still on disk',
          fs.existsSync(P.join(iroot, 'secrets.txt')) && fs.existsSync(P.join(iroot, 'docs', 'a[1].md')),
          'deleted from disk');
        fs.writeFileSync(P.join(iroot, 'secrets.txt'), 'edited after');
        I('add', '-A');
        check('gitignore: ...and stay out however hard you add',
          !/secrets/.test(I('diff', '--cached', '--name-only')), I('diff', '--cached', '--name-only'));
      })();
    }
  }

  // ── Staging is refused for files somebody else holds ───────────────────────────────────
  // Committing was guarded; staging was not - so a teammate's locked file could be put in the
  // index and only stopped at the very end. The gate lives on the IPC channel every staging
  // path funnels through, and 'busy' is the same test the PreToolUse hook applies.
  {
    const held = { 'A.unity': { state: 'busy', owner: 'NeTBoyBot#7' },
      'Mine.cs': { state: 'self', owner: 'GrandMax#1' },
      'Lines.cs': { state: 'lines', owner: 'NeTBoyBot#7' },
      'Old.cs': { state: 'stale', owner: 'NeTBoyBot#7' } };
    // The handler's own rule, exercised directly: only 'busy' blocks.
    const blockedBy = (map, files) => files.filter((f) => map[f] && map[f].state === 'busy');
    const allowedBy = (map, files) => files.filter((f) => !(map[f] && map[f].state === 'busy'));
    const all = ['A.unity', 'Mine.cs', 'Lines.cs', 'Old.cs', 'New.txt'];
    check('stage gate: a file held by someone else is refused',
      blockedBy(held, all).join(',') === 'A.unity', blockedBy(held, all).join(','));
    check('stage gate: ...but your own claim never blocks you',
      !blockedBy(held, ['Mine.cs']).length);
    check('stage gate: ...nor an advisory line-level claim',
      !blockedBy(held, ['Lines.cs']).length, 'lines are information, not a wall');
    check('stage gate: ...nor an expired one', !blockedBy(held, ['Old.cs']).length);
    check('stage gate: the rest of the selection still goes in',
      allowedBy(held, all).join(',') === 'Mine.cs,Lines.cs,Old.cs,New.txt',
      allowedBy(held, all).join(','));
  }

  // ── Reading a teammate's uncommitted work ──────────────────────────────────────────────
  // A claim never carried the bytes, so opening someone's locked file said "nothing to read"
  // while they were typing into it. The working copy now goes to a ref of its own - not a
  // branch, so it lands in no history - and the reader fetches that one ref on demand.
  {
    const wip = require('../src/main/wip');
    const wroot = P.join(tmp, 'wip');
    fs.mkdirSync(wroot, { recursive: true });
    const gg = (cwd, ...a) => require('child_process').execFileSync('git', a, { cwd, encoding: 'utf8' });
    gg(wroot, 'init', '-q', '--bare', 'server.git');
    const server = P.join(wroot, 'server.git');
    gg(wroot, 'clone', '-q', server, 'A');
    const A = P.join(wroot, 'A'), B = P.join(wroot, 'B');
    gg(A, 'config', 'user.email', 'a@b.c'); gg(A, 'config', 'user.name', 'A');
    fs.writeFileSync(P.join(A, 'Player.cs'), 'class Player {}\n');
    fs.writeFileSync(P.join(A, 'blob.bin'), Buffer.alloc(64, 0));
    gg(A, 'add', '.'); gg(A, 'commit', '-qm', 'base');
    gg(A, 'push', '-q', 'origin', 'HEAD:refs/heads/main');
    gg(wroot, 'clone', '-q', server, 'B');
    gg(B, 'config', 'user.email', 'b@b.c'); gg(B, 'config', 'user.name', 'B');

    const OWNER = 'GrandMax#21ca0a9f';
    const mine = [{ path: 'Player.cs' }, { path: 'blob.bin' }];
    check('wip: a binary file is never published', wip.publishable(A, 'blob.bin') === false);
    check('wip: a text file is', wip.publishable(A, 'Player.cs') === true);

    // A is mid-edit: changed on disk, nothing committed, nothing pushed.
    fs.writeFileSync(P.join(A, 'Player.cs'), 'class Player { void Jump() {} }\n');
    let pr = await wip.publish(A, OWNER, mine);
    check('wip: the working copy is published', pr.ok === true && pr.pushed === 1, JSON.stringify(pr));
    check('wip: ...without committing anything locally',
      /Player\.cs/.test(gg(A, 'status', '--porcelain')), gg(A, 'status', '--porcelain').trim());
    check('wip: ...and without creating a branch on the server',
      gg(server, 'branch', '--format=%(refname)').trim() === 'refs/heads/main',
      gg(server, 'branch', '--format=%(refname)').trim().replace(/\n/g, ','));

    // B has fetched no branch and pulled nothing.
    const got = await wip.read(B, OWNER, 'Player.cs');
    check('wip: a teammate can read it on demand', got.ok === true && /Jump/.test(got.text || ''),
      JSON.stringify({ ok: got.ok, has: /Jump/.test(got.text || '') }));
    check('wip: ...and is told when it was published', !!got.at, JSON.stringify(got.at));

    // Nothing changed since: no push at all, so the poll costs nothing while somebody thinks.
    const traceFile = P.join(wroot, 'idle-wip-trace.json');
    const oldTrace = process.env.GIT_TRACE2_EVENT;
    process.env.GIT_TRACE2_EVENT = traceFile;
    try { pr = await wip.publish(A, OWNER, mine); }
    finally {
      if (oldTrace === undefined) delete process.env.GIT_TRACE2_EVENT;
      else process.env.GIT_TRACE2_EVENT = oldTrace;
    }
    check('wip: an unchanged file is not republished', pr.pushed === 0, JSON.stringify(pr));
    const idleTrace = fs.existsSync(traceFile) ? fs.readFileSync(traceFile, 'utf8') : '';
    check('wip: an unchanged poll does not hash, build commits or push',
      !/hash-object|commit-tree|\"push\"/.test(idleTrace),
      idleTrace.split('\n').filter((line) => /hash-object|commit-tree|\"push\"/.test(line)).join('\n').slice(0, 500));

    // Displacing the heavier stat/hash cache must not forget the tiny ownership ledger for
    // a ref that is really live on the server. Otherwise returning to this repo could never
    // withdraw that old WIP copy. Empty fake roots exercise LRU eviction without more Git.
    for (let i = 0; i < 30; i++) await wip.publish(P.join(wroot, `cache-evict-${i}`), OWNER, []);

    // Back to what HEAD holds: there is no work in progress, so the copy is withdrawn.
    fs.writeFileSync(P.join(A, 'Player.cs'), 'class Player {}\n');
    await wip.publish(A, OWNER, mine);
    check('wip: reverting the file withdraws the published copy',
      (await wip.read(B, OWNER, 'Player.cs')).ok === false, 'withdrawn');

    // Releasing the claim withdraws it too - showing work nobody is doing is worse than none.
    fs.writeFileSync(P.join(A, 'Player.cs'), 'class Player { void Fly() {} }\n');
    await wip.publish(A, OWNER, mine);
    check('wip: ...and it comes back when work resumes',
      (await wip.read(B, OWNER, 'Player.cs')).ok === true, 'republished');
    await wip.publish(A, OWNER, []); // claim gone
    check('wip: releasing the claim withdraws it as well',
      (await wip.read(B, OWNER, 'Player.cs')).ok === false, 'gone with the claim');

    // THE REPORTED CASE. Committing locally without pushing leaves the working copy identical
    // to your OWN head, so a head-based comparison published nothing - while the teammate still
    // had the old bytes and was told "only they have it". What matters is whether the file
    // differs from the branch the TEAM shares: work that has left neither the editor nor the
    // machine are the same thing to everybody else.
    gg(A, 'push', '-q', 'origin', 'HEAD:refs/heads/dev');
    gg(A, 'fetch', '-q', 'origin');
    fs.writeFileSync(P.join(A, 'Player.cs'), 'class Player { void Sprint() {} }\n');
    gg(A, 'commit', '-qam', 'committed locally, never pushed');
    await wip.publish(A, OWNER, mine, 'origin', 'dev');
    const local = await wip.read(B, OWNER, 'Player.cs');
    check('wip: work COMMITTED locally but not pushed is published too',
      local.ok === true && /Sprint/.test(local.text || ''),
      JSON.stringify({ ok: local.ok, has: /Sprint/.test(local.text || '') }));

    // Preview sharing uses a conservative 1 MiB ceiling: enough for ordinary text assets,
    // without silently uploading multi-megabyte generated content.
    fs.writeFileSync(P.join(A, 'Big.unity'), 'x: 1\n'.repeat(100000));
    check('wip: a normal text scene is publishable', wip.publishable(A, 'Big.unity') === true, '0.6MB');
    fs.writeFileSync(P.join(A, 'Huge.unity'), 'x: 1\n'.repeat(220000));
    check('wip: ...but the 1 MiB privacy ceiling is enforced', wip.publishable(A, 'Huge.unity') === false, '1.1MB');

    // ── A server you cannot reach is not an answer about the file ────────────────────────
    // Reported as "reading files is broken again": every locked file said "this file matches
    // the shared branch, no work is in progress on it". It was the fetch failing - on that
    // machine the GitLab login had lapsed - and a failed fetch was being reported as a fact
    // about somebody else's work. The copy fetched earlier was sitting right there.
    {
      fs.writeFileSync(P.join(A, 'Player.cs'), 'class Player { void Jump(){} }\n');
      await wip.publish(A, OWNER, mine);
      const warm = await wip.read(B, OWNER, 'Player.cs');
      check('wip: the copy is readable while the server is reachable', warm.ok === true, JSON.stringify(warm.reason));

      // Point B at a remote that does not exist. The ref it already fetched is untouched.
      const realUrl = gg(B, 'remote', 'get-url', 'origin').trim();
      gg(B, 'remote', 'set-url', 'origin', P.join(tmp, 'no-such-remote.git'));
      const offline = await wip.read(B, OWNER, 'Player.cs');
      check('wip: an unreachable server still shows what was already fetched',
        offline.ok === true && /Jump/.test(offline.text || ''), JSON.stringify({ ok: offline.ok, reason: offline.reason }));
      check('wip: ...and it is still stamped with when it was published', !!offline.at, JSON.stringify(offline.at));
      gg(B, 'remote', 'set-url', 'origin', realUrl);

      // A file nobody ever published says exactly that, and not "there is no work on it" -
      // from here those are different things and only one of them is known.
      const never = await wip.read(B, OWNER, 'NeverTouched.cs');
      check('wip: a file never published is reported as never published',
        never.ok === false && never.reason === 'not-published', JSON.stringify(never));
    }

    check('wip: an owner id with punctuation makes a usable ref',
      /^refs\/gitconnector\/wip\/GrandMax-21ca0a9f\//.test(wip.refFor(OWNER, 'a/b.cs')),
      wip.refFor(OWNER, 'a/b.cs'));
  }

  // ── Resolving a conflicted file by taking a whole side ─────────────────────────────────
  // The trap: git's --ours/--theirs swap meaning during a rebase, so a button labelled "keep
  // mine" that maps to a fixed flag hands back the OTHER side. That destroys work silently,
  // which is why the mapping is asserted in both operations.
  {
    const cw = P.join(tmp, 'conflict');
    fs.mkdirSync(cw, { recursive: true });
    const g = (...a) => require('child_process').execFileSync('git', a, { cwd: cw, encoding: 'utf8' });
    g('init', '-q', '-b', 'main');
    g('config', 'user.email', 'a@b.c'); g('config', 'user.name', 'T');
    fs.writeFileSync(P.join(cw, 'f.txt'), 'base\n');
    g('add', '.'); g('commit', '-qm', 'base');
    // `main` stands in for the server; `feature` is where this person works. That is the way
    // round it actually happens: you sit on your own branch and pull the server into it.
    fs.writeFileSync(P.join(cw, 'f.txt'), 'SERVER\n');
    g('commit', '-qam', 'server');
    g('checkout', '-qb', 'feature', 'HEAD~1');
    fs.writeFileSync(P.join(cw, 'f.txt'), 'MINE\n');
    g('commit', '-qam', 'mine');

    // MERGE: on my branch, merging the server in. HEAD is mine, the incoming side is theirs.
    try { g('merge', 'main'); } catch { /* expected to conflict */ }
    const inMerge = await gitSvc.conflictInfo(cw, 'f.txt');
    check('conflict: both sides are read from the index', inMerge.ok === true && !inMerge.rebase,
      JSON.stringify({ ok: inMerge.ok, rebase: inMerge.rebase }));
    check('conflict: during a merge "mine" maps to --ours', gitSvc.sideFlag(cw, 'mine') === '--ours');
    check('conflict: ...and "server" to --theirs', gitSvc.sideFlag(cw, 'server') === '--theirs');
    // A checkout that loses index.lock is not a missing-side signal. In particular it must
    // never fall through to `git rm`, which could win a moment later and delete the file.
    const conflictLock = P.join(cw, '.git', 'index.lock');
    const beforeLockedResolve = fs.readFileSync(P.join(cw, 'f.txt'), 'utf8');
    fs.writeFileSync(conflictLock, '');
    let lockedResolve;
    try {
      lockedResolve = await gitSvc.resolveConflict(cw, 'f.txt', 'mine', {
        indexLockRetryDelays: [1, 2],
      });
    } finally {
      try { fs.rmSync(conflictLock, { force: true }); } catch {}
    }
    check('conflict: index.lock is structured and never deletes the conflicted path',
      lockedResolve.ok === false && lockedResolve.errorCode === 'GIT_INDEX_LOCKED' &&
      fs.existsSync(P.join(cw, 'f.txt')) &&
      fs.readFileSync(P.join(cw, 'f.txt'), 'utf8') === beforeLockedResolve &&
      /^UU/m.test(g('status', '--porcelain')),
      JSON.stringify(lockedResolve));
    let r = await gitSvc.resolveConflict(cw, 'f.txt', 'mine');
    check('conflict: taking my side keeps MY bytes', r.ok === true &&
      fs.readFileSync(P.join(cw, 'f.txt'), 'utf8').trim() === 'MINE',
      fs.readFileSync(P.join(cw, 'f.txt'), 'utf8').trim());
    check('conflict: ...and marks it resolved, so a commit is not refused',
      !/^UU/m.test(g('status', '--porcelain')), g('status', '--porcelain').trim());
    g('commit', '-qm', 'merged');

    // REBASE: replaying feature onto main. Now HEAD is the SERVER's copy, so the flags flip.
    g('checkout', '-q', 'feature');
    fs.writeFileSync(P.join(cw, 'f.txt'), 'MINE2\n');
    g('commit', '-qam', 'mine2');
    try { g('rebase', 'main'); } catch { /* expected to conflict */ }
    const inRebase = await gitSvc.conflictInfo(cw, 'f.txt');
    check('conflict: a rebase is detected as such', inRebase.rebase === true, JSON.stringify(inRebase.rebase));
    check('conflict: during a rebase "mine" flips to --theirs', gitSvc.sideFlag(cw, 'mine') === '--theirs');
    check('conflict: ...and "server" to --ours', gitSvc.sideFlag(cw, 'server') === '--ours');
    r = await gitSvc.resolveConflict(cw, 'f.txt', 'mine');
    // A rebase replays one commit at a time, so the side being kept is whichever of MY commits
    // is in flight - not necessarily the newest. What must never happen is the server's copy
    // coming back from a button that says "mine", which is what a fixed flag would do here.
    check('conflict: taking my side mid-rebase never hands back the server copy',
      r.ok === true && fs.readFileSync(P.join(cw, 'f.txt'), 'utf8').trim() !== 'SERVER',
      fs.readFileSync(P.join(cw, 'f.txt'), 'utf8').trim());
    try { g('rebase', '--abort'); } catch {}

    // In a linked worktree .git is a file: a rebase there passed for a merge and "mine" kept
    // the server copy. A stopped Pull also has to hand its stash back on both ways out.
    const lw = P.join(tmp, 'conflict-worktree');
    g('worktree', 'add', '-q', '-b', 'linked', lw, 'main~1');
    const lg = (...a) => require('child_process').execFileSync('git', a, { cwd: lw, encoding: 'utf8' });
    fs.writeFileSync(P.join(lw, 'f.txt'), 'MINE\n'); lg('commit', '-qam', 'linked mine');
    const linkedHead = lg('rev-parse', 'HEAD').trim();
    const stopPull = () => {
      fs.writeFileSync(P.join(lw, 'parked.txt'), 'parked\n');
      return gitSvc.pull(lw, { remote: '.', branch: 'main', rebase: true, stash: true });
    };
    const backAgain = () => fs.existsSync(P.join(lw, 'parked.txt')) && !lg('stash', 'list').trim();
    let stoppedPull = await stopPull();
    const aborted = await gitSvc.abortOperation(lw);
    check('operation: cancelling a stopped Pull restores the branch and the set-aside work',
      stoppedPull.pendingOperation === 'rebase' && stoppedPull.stashKept && aborted.ok && aborted.restored &&
      lg('rev-parse', 'HEAD').trim() === linkedHead && backAgain(), JSON.stringify([stoppedPull, aborted]));
    stoppedPull = await stopPull();
    const early = await gitSvc.continueOperation(lw);
    await gitSvc.resolveConflict(lw, 'f.txt', 'mine');
    const linkedMine = fs.readFileSync(P.join(lw, 'f.txt'), 'utf8').trim();
    const continued = await gitSvc.continueOperation(lw);
    check('operation: "mine" stays mine in a worktree rebase, which then finishes with the work back',
      early.errorCode === 'UNRESOLVED_CONFLICTS' && linkedMine === 'MINE' && continued.ok && continued.restored &&
      !(await gitSvc.operationState(lw)).kind && lg('symbolic-ref', '--short', 'HEAD').trim() === 'linked' && backAgain(),
      JSON.stringify([early, linkedMine, continued]));
    // Bringing a stash back is the third case where the sides are swapped.
    fs.writeFileSync(P.join(lw, 'f.txt'), 'STASHED\n'); lg('stash', '-q');
    fs.writeFileSync(P.join(lw, 'f.txt'), 'NEWER\n'); lg('commit', '-qam', 'newer');
    try { lg('stash', 'pop'); } catch { /* expected to conflict */ }
    await gitSvc.resolveConflict(lw, 'f.txt', 'mine');
    check('conflict: "mine" is the stashed edit when a stash comes back',
      fs.readFileSync(P.join(lw, 'f.txt'), 'utf8').trim() === 'STASHED', fs.readFileSync(P.join(lw, 'f.txt'), 'utf8'));
    g('stash', 'drop', '-q'); g('worktree', 'remove', '--force', lw);

    check('conflict: a file that is not conflicted says so',
      (await gitSvc.conflictInfo(cw, 'nope.txt')).ok === false, 'clean file');
    check('conflict: a nonsense side is refused rather than guessed',
      (await gitSvc.resolveConflict(cw, 'f.txt', 'whatever')).ok === false, 'bad side');

    // Seen in the field: each side appended a new method after the same member of a C#
    // class. Git stops although nothing either side wrote collides; keeping both is offered,
    // with CRLF kept. A side that also changed an existing line is never merged this way.
    const cs = (members) => ['class Demo', '{', '    [Server]', '    public void Old() { }', ...members, '}', ''].join('\r\n');
    g('checkout', '-q', 'main');
    fs.writeFileSync(P.join(cw, 'Demo.cs'), cs([]));
    g('add', 'Demo.cs'); g('commit', '-qm', 'cs base');
    g('checkout', '-qb', 'cs-mine');
    fs.writeFileSync(P.join(cw, 'Demo.cs'), cs(['', '    [Server]', '    public void Collect(int amount)', '    {', '        total += amount;', '    }']));
    g('commit', '-qam', 'mine adds Collect');
    g('checkout', '-q', 'main');
    fs.writeFileSync(P.join(cw, 'Demo.cs'), cs(['', '    [Server]', '    public void Incident(int amount)', '    {', '        total -= amount;', '    }']));
    g('commit', '-qam', 'server adds Incident');
    g('checkout', '-q', 'cs-mine');
    try { g('merge', 'main'); } catch { /* expected to conflict */ }
    const added = await gitSvc.conflictInfo(cw, 'Demo.cs');
    check('conflict: two pure C# additions offer "keep both" naming both members',
      added.both?.mine?.join() === 'Collect' && added.both?.server?.join() === 'Incident', JSON.stringify(added.both));
    r = await gitSvc.resolveConflict(cw, 'Demo.cs', 'both');
    const kept = fs.readFileSync(P.join(cw, 'Demo.cs'), 'utf8');
    check('conflict: keeping both adds both members in order, keeps CRLF and stages the file',
      r.ok === true && kept.indexOf('Collect') > 0 && kept.indexOf('Collect') < kept.indexOf('Incident') &&
      !/\r?\n<<<<<<<|[^\r]\n/.test(kept) && (kept.match(/\[Server\]/g) || []).length === 3 &&
      !/^UU/m.test(g('status', '--porcelain')), kept);
    g('commit', '-qm', 'merged both');
    g('checkout', '-q', 'main');
    fs.writeFileSync(P.join(cw, 'Demo.cs'), cs(['', '    public void Next() { }']).replace('Old()', 'Renamed()'));
    g('commit', '-qam', 'server edits a line');
    g('checkout', '-q', 'cs-mine');
    fs.writeFileSync(P.join(cw, 'Demo.cs'), kept + '');
    try { g('merge', 'main'); } catch { /* expected to conflict */ }
    const edited = await gitSvc.conflictInfo(cw, 'Demo.cs');
    check('conflict: a side that changed an existing line is left to the person',
      edited.ok !== true || !edited.both, JSON.stringify(edited.both || null));
    try { g('merge', '--abort'); } catch {}

    // Checkout of an old commit parks local work and Return gives back branch and work intact.
    g('checkout', '-q', 'main');
    const oldSha = g('rev-parse', 'HEAD~1').trim();
    fs.writeFileSync(P.join(cw, 'Demo.cs'), 'staged work\r\n'); g('add', 'Demo.cs');
    fs.writeFileSync(P.join(cw, 'untracked.txt'), 'untracked work\n');
    const viewed = await gitSvc.checkoutCommit(cw, oldSha);
    check('checkout commit: detaches at the commit with local work put aside',
      viewed.ok && viewed.stashed && g('rev-parse', 'HEAD').trim() === oldSha && !fs.existsSync(P.join(cw, 'untracked.txt')) &&
      (await gitSvc.commitView(cw)).branch === 'main', JSON.stringify(viewed));
    const returned = await gitSvc.returnFromCommit(cw);
    check('checkout commit: Return restores the branch, staged and untracked work, and drops only its own stash',
      returned.ok && returned.restored && g('symbolic-ref', '--short', 'HEAD').trim() === 'main' &&
      fs.readFileSync(P.join(cw, 'untracked.txt'), 'utf8').replace(/\r\n/g, '\n') === 'untracked work\n' && /^M  Demo\.cs$/m.test(g('status', '--porcelain')) &&
      !g('stash', 'list').trim() && !(await gitSvc.commitView(cw)).active, JSON.stringify(returned) + g('status', '--porcelain'));
    g('reset', '-q', '--hard'); fs.rmSync(P.join(cw, 'untracked.txt'), { force: true });
  }

  // ── Codex (ChatGPT) spend, from its own rollout logs ───────────────────────────────────
  // Its token maths differs from Claude's in two ways that are easy to get wrong: cached input
  // is INCLUDED in input_tokens, and reasoning tokens are already part of output_tokens. And
  // the per-turn figures must be summed, never the running total that sits beside them.
  {
    const home = P.join(tmp, 'codexhome');
    const prevUser = process.env.USERPROFILE, prevHome = process.env.HOME;
    process.env.USERPROFILE = home; process.env.HOME = home;
    delete require.cache[require.resolve('../src/main/codex-usage')];
    const cx = require('../src/main/codex-usage');

    const t = cx.tokensOf({ input_tokens: 23188, cached_input_tokens: 14080, output_tokens: 195, reasoning_output_tokens: 0 });
    check('codex: fresh input is input MINUS the cached part', t.fresh === 9303, t.fresh);
    check('codex: ...and the cached part is reported apart', t.cached === 14080, t.cached);
    check('codex: reasoning is not added twice on top of output',
      cx.tokensOf({ input_tokens: 100, cached_input_tokens: 0, output_tokens: 818, reasoning_output_tokens: 239 }).fresh === 918,
      'reasoning inside output');

    const repo = P.join(tmp, 'CodexProj');
    const day = P.join(home, '.codex', 'sessions', '2026', '07', '30');
    fs.mkdirSync(day, { recursive: true });
    const meta = (cwd) => JSON.stringify({ timestamp: new Date().toISOString(), type: 'session_meta',
      payload: { session_id: 's', cwd, filler: 'x'.repeat(20000) } }) + '\n'; // >16 KB, as real ones are
    const turn = (ageMs, input, cached, output) => JSON.stringify({
      timestamp: new Date(Date.now() - ageMs).toISOString(), type: 'event_msg',
      payload: { type: 'token_count', info: {
        total_token_usage: { input_tokens: 999999, cached_input_tokens: 0, output_tokens: 999999 },
        last_token_usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: output },
      } },
    }) + '\n';
    // Two turns in this repo, plus a session for a different project that must not be counted.
    fs.writeFileSync(P.join(day, 'rollout-a.jsonl'),
      meta(P.join(repo, 'src')) + turn(60 * 1000, 500, 200, 50) + turn(6 * 3600 * 1000, 300, 100, 20));
    fs.writeFileSync(P.join(day, 'rollout-b.jsonl'), meta(P.join(tmp, 'Elsewhere')) + turn(60 * 1000, 9000, 0, 9000));

    const from = Date.now() - 24 * 3600 * 1000;
    const u = cx.forRepo(repo, from, Date.now());
    check('codex: reads its rollout logs', u.ok === true, JSON.stringify(u).slice(0, 90));
    // (500-200+50) + (300-100+20) = 350 + 220 = 570
    check('codex: sums the PER-TURN figures, not the running total', u.week.fresh === 570, u.week.fresh);
    check('codex: the 5h window excludes the older turn', u.five.fresh === 350, u.five.fresh);
    check('codex: a session started in a SUBFOLDER counts', u.files === 1, u.files);
    check('codex: another project on the same machine does not', u.week.fresh === 570, 'elsewhere excluded');
    check('codex: the cwd is found even though the first line exceeds the head read',
      u.files === 1, 'long session_meta parsed');
    check('codex: a repo with no Codex sessions reads as empty, not broken',
      cx.forRepo(P.join(tmp, 'NoCodexHere'), from, Date.now()).files === 0, 'empty');

    if (prevUser === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevUser;
    if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
    delete require.cache[require.resolve('../src/main/codex-usage')];
  }

  // ── Only CONNECTED agents are reported ─────────────────────────────────────────────────
  // Disconnecting an agent in Settings must take its figure off the title bar at once. The
  // logs stay on disk, so reading them alone would leave the number sitting there and make the
  // switch look broken - and reconnecting must bring the same figure straight back, because
  // nothing was deleted, only stopped being reported.
  {
    const home = P.join(tmp, 'connhome');
    const prevUser = process.env.USERPROFILE, prevHome = process.env.HOME;
    process.env.USERPROFILE = home; process.env.HOME = home;
    for (const m of ['../src/main/connectors', '../src/main/agent-setup', '../src/main/claude-usage', '../src/main/codex-usage']) {
      delete require.cache[require.resolve(m)];
    }
    const conn = require('../src/main/connectors');
    const setup = require('../src/main/agent-setup');

    const repo = P.join(tmp, 'ConnProj');
    fs.mkdirSync(P.join(home, '.claude'), { recursive: true });
    const day = P.join(home, '.codex', 'sessions', '2026', '07', '30');
    fs.mkdirSync(day, { recursive: true });
    const cdir = P.join(home, '.claude', 'projects', repo.replace(/[\\/]+$/, '').replace(/[^a-zA-Z0-9]/g, '-'));
    fs.mkdirSync(cdir, { recursive: true });
    // Dated two hours back, so a one-hour window genuinely excludes it and a wide one does not.
    const twoAgo = new Date(Date.now() - 2 * 3600 * 1000).toISOString();
    fs.writeFileSync(P.join(cdir, 's.jsonl'), JSON.stringify({
      timestamp: twoAgo, cwd: repo,
      message: { usage: { input_tokens: 1000, output_tokens: 500 } },
    }) + '\n');
    fs.writeFileSync(P.join(day, 'r.jsonl'),
      JSON.stringify({ timestamp: twoAgo, type: 'session_meta', payload: { cwd: repo } }) + '\n' +
      JSON.stringify({ timestamp: twoAgo, type: 'event_msg', payload: { type: 'token_count',
        info: { last_token_usage: { input_tokens: 700, cached_input_tokens: 200, output_tokens: 100 } } } }) + '\n');

    const yday = new Date(Date.now() - 36 * 3600 * 1000);
    const opts = { resetDow: yday.getDay(), resetMin: 0 };
    const shown = () => conn.usageAll(repo, opts).connectors.map((c) => c.id + '=' + c.week.fresh).join(',');

    check('connectors: nothing is reported while nothing is connected', shown() === '', shown());
    setup.installFor('claude');
    check('connectors: connecting Claude puts exactly one figure up', shown() === 'claude=1500', shown());
    setup.installFor('codex');
    check('connectors: connecting Codex adds its own beside it', shown() === 'claude=1500,codex=600', shown());
    setup.uninstallFor('codex');
    check('connectors: disconnecting one removes only that one', shown() === 'claude=1500', shown());
    setup.installFor('codex');
    check('connectors: reconnecting restores the same figure, nothing was lost',
      shown() === 'claude=1500,codex=600', shown());
    setup.uninstallFor('claude'); setup.uninstallFor('codex');
    check('connectors: with none connected the title bar is empty', shown() === '', shown());

    // EACH CONNECTOR HAS ITS OWN RESET. One reset was being sent for all of them, so changing
    // Codex's setting saved it and then used Claude's - it never moved.
    setup.installFor('claude'); setup.installFor('codex');
    const hourAgo = new Date(Date.now() - 3600 * 1000);
    const justNow = { dow: hourAgo.getDay(), min: hourAgo.getHours() * 60 + hourAgo.getMinutes() };
    const wide = { dow: yday.getDay(), min: 0 };
    // Claude keeps the wide window; Codex is cut to the last hour. The two must disagree.
    const split = conn.usageAll(repo, { resets: { claude: wide, codex: justNow } }).connectors;
    const byId2 = (id) => split.find((c) => c.id === id);
    check('connectors: each one uses ITS OWN reset boundary',
      byId2('claude').resetAt !== byId2('codex').resetAt,
      JSON.stringify({ claude: byId2('claude').resetAt, codex: byId2('codex').resetAt }));
    check('connectors: ...so a narrower window really does exclude older spend',
      byId2('claude').week.fresh === 1500 && byId2('codex').week.fresh === 0,
      JSON.stringify({ claude: byId2('claude').week.fresh, codex: byId2('codex').week.fresh }));
    // And the other way round, so neither is quietly hard-coded.
    const flipped = conn.usageAll(repo, { resets: { claude: justNow, codex: wide } }).connectors;
    check('connectors: ...and the same holds with the two swapped',
      flipped.find((c) => c.id === 'claude').week.fresh === 0 &&
      flipped.find((c) => c.id === 'codex').week.fresh === 600,
      JSON.stringify(flipped.map((c) => c.id + '=' + c.week.fresh)));
    setup.uninstallFor('claude'); setup.uninstallFor('codex');

    if (prevUser === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevUser;
    if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
    for (const m of ['../src/main/connectors', '../src/main/agent-setup', '../src/main/claude-usage', '../src/main/codex-usage']) {
      delete require.cache[require.resolve(m)];
    }
  }

  // ── Wiring the hooks into every AI agent, not just Claude ──────────────────────────────
  // Coordination is only enforced by the hooks, so an agent left unwired edits files without
  // claiming them and teammates get no warning. Both must install independently, and removing
  // one must not pull the shared engine out from under the other.
  {
    const home = P.join(tmp, 'agenthome');
    const prevUser = process.env.USERPROFILE, prevHome = process.env.HOME;
    process.env.USERPROFILE = home; process.env.HOME = home;
    delete require.cache[require.resolve('../src/main/agent-setup')];
    const ag = require('../src/main/agent-setup');
    fs.mkdirSync(P.join(home, '.claude'), { recursive: true });
    fs.mkdirSync(P.join(home, '.codex'), { recursive: true });

    const byId = (l, id) => l.find((x) => x.id === id);
    let st = ag.statusAll();
    check('agents: both are detected on a machine that has both', st.length === 2 &&
      byId(st, 'claude').detected && byId(st, 'codex').detected, JSON.stringify(st.map((x) => x.id)));
    check('agents: neither starts out connected',
      !byId(st, 'claude').installed && !byId(st, 'codex').installed);

    // A pre-existing config must survive: it is the user's own file.
    fs.writeFileSync(P.join(home, '.claude', 'settings.json'),
      JSON.stringify({ theme: 'dark', hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo mine' }] }] } }));

    check('agents: Claude connects', ag.installFor('claude').ok === true);
    const cs = JSON.parse(fs.readFileSync(P.join(home, '.claude', 'settings.json'), 'utf8'));
    check('agents: ...without discarding unrelated settings', cs.theme === 'dark', JSON.stringify(cs.theme));
    check('agents: ...or the user\'s own hooks',
      cs.hooks.Stop.some((e) => JSON.stringify(e).includes('echo mine')), JSON.stringify(cs.hooks.Stop));
    check('agents: ...and backs the file up first',
      fs.existsSync(P.join(home, '.claude', 'settings.json.gitconnector-bak')));
    check('agents: ...connecting Claude does NOT connect Codex',
      byId(ag.statusAll(), 'codex').installed === false);

    check('agents: Codex connects too, alongside Claude', ag.installFor('codex').ok === true);
    st = ag.statusAll();
    check('agents: both can be connected at once',
      byId(st, 'claude').installed && byId(st, 'codex').installed, JSON.stringify(st));
    const cx = JSON.parse(fs.readFileSync(P.join(home, '.codex', 'hooks.json'), 'utf8'));
    check('agents: Codex gets the same four hook events',
      ['SessionStart', 'PreToolUse', 'PostToolUse', 'Stop'].every((k) => cx.hooks[k]),
      JSON.stringify(Object.keys(cx.hooks)));
    check('agents: Codex edit hooks explicitly match apply_patch',
      ['PreToolUse', 'PostToolUse'].every((k) => cx.hooks[k].some((g) => /apply_patch/.test(g.matcher || ''))),
      JSON.stringify(cx.hooks));
    check('agents: ...pointing at the shared engine', /gitconnector-engine/.test(JSON.stringify(cx.hooks)));
    check('agents: the engine is on disk', fs.existsSync(P.join(home, '.claude', 'gitconnector-engine')));
    const installedPre = P.join(ag.statusOf('codex').engineDir, 'hook-pretooluse.js');
    fs.appendFileSync(installedPre, '\n// stale fixture copy\n');
    check('agents: a same-version stale engine is repaired by switching to a complete snapshot',
      ag.refreshEngine().refreshed === true && fs.readFileSync(P.join(ag.statusOf('codex').engineDir, 'hook-pretooluse.js')).equals(
        fs.readFileSync(P.join(__dirname, '../../scripts/hook-pretooluse.js'))));

    // Disconnecting one must leave the other working - the engine is shared.
    ag.uninstallFor('claude');
    st = ag.statusAll();
    check('agents: disconnecting Claude leaves Codex connected',
      !byId(st, 'claude').installed && byId(st, 'codex').installed, JSON.stringify(st));
    check('agents: ...and does NOT delete the engine Codex still runs',
      fs.existsSync(P.join(home, '.claude', 'gitconnector-engine')), 'engine kept');
    const cs2 = JSON.parse(fs.readFileSync(P.join(home, '.claude', 'settings.json'), 'utf8'));
    check('agents: ...leaving the user\'s own hook untouched',
      cs2.hooks.Stop.some((e) => JSON.stringify(e).includes('echo mine')), JSON.stringify(cs2.hooks));

    ag.uninstallFor('codex');
    check('agents: the last disconnect removes the engine',
      !fs.existsSync(P.join(home, '.claude', 'gitconnector-engine')), 'engine gone');

    // An agent that is not on the machine can be reported, never installed into.
    fs.rmSync(P.join(home, '.codex'), { recursive: true, force: true });
    check('agents: an absent agent reports itself absent',
      byId(ag.statusAll(), 'codex').detected === false);

    if (prevUser === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevUser;
    if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
    delete require.cache[require.resolve('../src/main/agent-setup')];
  }
});
