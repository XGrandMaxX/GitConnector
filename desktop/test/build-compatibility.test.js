'use strict';

const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const semver = require('semver');
const pkg = require('../package.json');
const rootPkg = require('../../package.json');
const { cacheRoot } = require('../build/fix-wincodesign');

const ci = fs.readFileSync(path.resolve(__dirname, '../../.gitlab-ci.yml'), 'utf8');
assert.match(ci, /^image: node:24-bookworm\r?$/m);
assert(semver.satisfies('24.0.0', pkg.engines.node));
assert(semver.satisfies('24.0.0', rootPkg.engines.node));
for (const dependency of ['electron', 'electron-builder']) {
  const engine = require(`${dependency}/package.json`).engines.node;
  assert(semver.satisfies('24.0.0', engine), `${dependency} supports the CI runtime`);
}
assert.match(pkg.scripts.portable, /node build\/stage\.js.*electron-builder --win --x64 --dir --publish never$/);
assert(!pkg.scripts.portable.includes('electron-packager'));
assert(!pkg.devDependencies['@electron/packager']);
assert(pkg.build.files.some((entry) => entry.from === 'build/stage/src' && entry.to === 'src'));
assert.deepEqual(pkg.build.electronFuses, {
  runAsNode: false,
  enableNodeOptionsEnvironmentVariable: false,
  enableNodeCliInspectArguments: false,
  enableEmbeddedAsarIntegrityValidation: true,
  onlyLoadAppFromAsar: true,
});
const override = path.resolve(__dirname, '../../.cache/builder');
const local = path.resolve(__dirname, '../../.cache/local-app-data');
assert.equal(cacheRoot({ ELECTRON_BUILDER_CACHE: override, LOCALAPPDATA: local }),
  path.join(override, 'winCodeSign'));
assert.equal(cacheRoot({ ELECTRON_BUILDER_CACHE: `  ${override}  `, LOCALAPPDATA: local }),
  path.join(override, 'winCodeSign'));
const fallback = path.join(local, 'electron-builder', 'Cache', 'winCodeSign');
assert.equal(cacheRoot({ LOCALAPPDATA: local }), fallback);
assert.equal(cacheRoot({ ELECTRON_BUILDER_CACHE: ' ', LOCALAPPDATA: local }), fallback);
assert.equal(cacheRoot({ ELECTRON_BUILDER_CACHE: 'relative-cache', LOCALAPPDATA: local }), fallback);
const installer = fs.readFileSync(path.resolve(__dirname, '../build/installer.nsh'), 'utf8');
const processTemplate = fs.readFileSync(path.resolve(__dirname,
  '../node_modules/app-builder-lib/templates/nsis/include/allowOnlyOneInstallerInstance.nsh'), 'utf8');
const customProcessCheck = /!macro customCheckAppRunning\r?\n([\s\S]*?)!macroend/.exec(installer)[1];
const initializePowerShell = customProcessCheck.indexOf('!insertmacro IS_POWERSHELL_AVAILABLE');
assert(initializePowerShell >= 0 && initializePowerShell < customProcessCheck.indexOf('${GetProcessInfo}') &&
  initializePowerShell < customProcessCheck.indexOf('!insertmacro GC_FIND_PROCESS'),
  'custom NSIS process checks must initialize builder 26 PowerShell state before use');
assert.match(processTemplate, /!macro IS_POWERSHELL_AVAILABLE\r?\n\s+Var \/GLOBAL IsPowerShellAvailable/);
assert.match(processTemplate, /!macro FIND_PROCESS[^\r\n]*\r?\n\s+\$\{if\} \$IsPowerShellAvailable/);
assert.notEqual(pkg.build.nsis.warningsAsErrors, false, 'NSIS compatibility must not disable compiler warnings');
assert(!/!macro customRemoveFiles\b|^\s*RMDir\b|\/REBOOTOK/m.test(installer),
  'use the stock atomic update/rollback; never defer deletion of reused install paths');
for (const hook of ['customInit', 'customUnInit', 'customUnInstall', 'customCheckAppRunning']) {
  const body = new RegExp(`!macro ${hook}\\r?\\n([\\s\\S]*?)!macroend`).exec(installer)[1];
  assert(/GC_GUARD_INSTALL_TARGETS|Call un\.GC_GuardInstallPath/.test(body), `${hook} validates the target`);
}
assert(customProcessCheck.indexOf('GC_GUARD_INSTALL_TARGETS') < initializePowerShell);
assert(!customProcessCheck.includes('%SYSTEMROOT%'));
assert.equal((customProcessCheck.match(/nsExec::Exec `"\$CmdPath" \/c ""\$SYSDIR\\taskkill\.exe"/g) || []).length, 2);
assert.match(installer, /ReadRegStr \$1 \$\{ROOT_KEY\} "\$\{INSTALL_REGISTRY_KEY\}" InstallLocation/);
assert.match(installer, /Call GetInQuotes\s+Call GetFileParent\s+Pop \$1/);
assert.match(installer, /!insertmacro GC_GUARD_OLD_INSTALL SHELL_CONTEXT/);
assert.match(installer, /!insertmacro GC_GUARD_OLD_INSTALL HKEY_CURRENT_USER/);
const nsisTemplates = path.resolve(__dirname, '../node_modules/app-builder-lib/templates/nsis');
const installerTemplate = fs.readFileSync(path.join(nsisTemplates, 'installer.nsi'), 'utf8');
const uninstallTemplate = fs.readFileSync(path.join(nsisTemplates, 'uninstaller.nsh'), 'utf8');
const installSection = fs.readFileSync(path.join(nsisTemplates, 'installSection.nsh'), 'utf8');
assert(installerTemplate.indexOf('!insertmacro initMultiUser') < installerTemplate.indexOf('!insertmacro customInit'));
assert(installSection.indexOf('!insertmacro CHECK_APP_RUNNING') < installSection.indexOf('!insertmacro uninstallOldVersion'));
assert(uninstallTemplate.indexOf('!insertmacro customUnInstall') < uninstallTemplate.indexOf('Call un.atomicRMDir',
  uninstallTemplate.indexOf('Section "un.')));
assert.match(uninstallTemplate, /Call un\.atomicRMDir[\s\S]*Call un\.restoreFiles[\s\S]*Abort/);

// Optional native regression: execute only the isolated path predicates, never an
// installer/uninstaller, and write the result exclusively to this workspace cache.
if (process.argv.includes('--nsis-guards') && process.platform === 'win32') {
  const { spawnSync } = require('child_process');
  const scratchRoot = path.resolve(process.env.GC_TEST_CACHE_ROOT || path.resolve(__dirname, '../../.cache'));
  fs.mkdirSync(scratchRoot, { recursive: true });
  const scratch = fs.mkdtempSync(path.join(scratchRoot, 'nsis-guards-'));
  function findCompiler(dir, depth = 0) {
    if (depth > 4 || !fs.existsSync(dir)) return null;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const candidate = path.join(dir, entry.name);
      if (entry.isFile() && entry.name.toLowerCase() === 'makensis.exe') return candidate;
      if (entry.isDirectory()) { const found = findCompiler(candidate, depth + 1); if (found) return found; }
    }
    return null;
  }
  const compiler = findCompiler(process.env.ELECTRON_BUILDER_CACHE || path.join(scratchRoot, 'electron-builder'));
  assert(compiler, 'build the Windows package once to populate the NSIS compiler cache');
  const cases = [
    ['', 0], ['C:', 0], ['C:\\', 0], ['C:/', 0], ['C:\\child\\..\\', 0],
    ['relative\\folder', 0], ['\\Windows', 0], ['\\\\server', 0],
    ['\\\\server\\share', 0], ['\\\\server\\share\\', 0],
    ['\\\\server\\share\\folder\\..\\', 0],
    ['\\\\?\\C:\\', 0], ['\\\\.\\C:\\', 0],
    ['C:\\Users\\*', 0], ['C:\\Users\\?', 0], ['C:\\Users\\"bad"', 0],
    ['C:\\Users\\DemoUser', 0], ['C:\\Users\\DemoUser', 0],
    ['C:\\Users\\DemoUser\\bad$\\tname', 0], ['C:\\Users\\DemoUser\\bad$\\rname', 0], ['C:\\Users\\DemoUser\\bad$\\nname', 0],
    ['$PROFILE', 0], ['$PROFILE\\..', 0], ['$PROFILE\\AppData', 0],
    ['$DESKTOP', 0], ['$DOCUMENTS', 0], ['$DOCUMENTS\\child\\..\\', 0],
    ['$WINDIR', 0], ['$WINDIR\\.', 0], ['$WINDIR\\child\\..\\', 0],
    ['$WINDIR. ', 0],
    [(process.env.WINDIR || process.env.SystemRoot).toLowerCase(), 0],
    ['$SYSDIR', 0], ['$WINDIR\\System32', 0], ['$WINDIR\\SysWOW64', 0], ['$WINDIR\\Sysnative', 0],
    ['$APPDATA', 0], ['$LOCALAPPDATA', 0], ['$TEMP', 0],
    ['$PROGRAMFILES', 0], ['$PROGRAMFILES32', 0], ['$PROGRAMFILES64', 0],
    ['$COMMONFILES', 0], ['$COMMONFILES32', 0], ['$COMMONFILES64', 0],
    ['$LOCALAPPDATA\\Programs', 0], ['$LOCALAPPDATA\\Programs\\.', 0],
    ['$LOCALAPPDATA\\Programs\\GitConnector Desktop', 1],
    ['$PROGRAMFILES\\GitConnector Desktop', 1], ['$DESKTOP\\GitConnector', 1],
    ['D:\\Legacy Apps\\My Custom GitConnector', 1],
    ["D:\\Legacy Apps\\O'Connor\\GitConnector", 1],
    [scratch, 0], [path.join(scratch, 'dedicated-app'), 1],
  ];
  // The junction itself is a fresh workspace fixture; no files are changed in
  // its existing target. Predicates only read metadata and close their handles.
  const guardAliases = [];
  try {
  const rootAlias = path.join(scratch, 'known-root-alias');
  fs.symlinkSync(path.parse(scratch).root, rootAlias, 'junction');
  guardAliases.push(rootAlias);
  cases.push([rootAlias, 0]);
  const systemAlias = path.join(scratch, 'known-system-alias');
  fs.symlinkSync(process.env.WINDIR || process.env.SystemRoot, systemAlias, 'junction');
  guardAliases.push(systemAlias);
  cases.push([systemAlias, 0]);
  cases.push([path.join(systemAlias, 'dedicated-nonexistent-gitconnector-dir'), 1]);
  const output = path.join(scratch, 'result.txt');
  const harness = path.join(scratch, 'guard-test.nsi');
  const executable = path.join(scratch, 'guard-test.exe');
  const escape = (value) => value.replaceAll('"', '$\\"');
  const guardMacros = installer.slice(installer.indexOf('!macro GC_CHECK_PROTECTED_ROOT'),
    installer.indexOf('!macro customHeader'));
  const processEscape = installer.slice(installer.indexOf('!macro GC_FIND_PROCESS'),
    installer.indexOf('!macro customCheckAppRunning'));
  fs.writeFileSync(harness, `Unicode true\nRequestExecutionLevel user\nSilentInstall silent\n` +
    `Name "GitConnector path guard test"\nOutFile "${escape(executable)}"\n!include LogicLib.nsh\nVar installMode\n` +
    guardMacros + '\n!define APP_EXECUTABLE_FILENAME "unused-test.exe"\n' +
    '!macro FIND_PROCESS FILE RESULT\nFileWrite $9 "escaped:$INSTDIR$\\r$\\n"\nStrCpy ${RESULT} 0\n!macroend\n' +
    processEscape + '\n!insertmacro GC_PATH_GUARD_FUNCTIONS ""\nSection\nSetShellVarContext current\n' +
    `FileOpen $9 "${escape(output)}" w\n` + cases.map(([candidate], index) =>
      `Push "${escape(candidate)}"\nCall GC_IsSafeInstallPath\nPop $0\nFileWrite $9 "${index}:$0$\\r$\\n"\n`).join('') +
    // Exercise the assertion only with a dedicated non-existent path; no mutation.
    `Push "${escape(path.join(scratch, 'dedicated-app'))}"\nCall GC_GuardInstallPath\n` +
    // Existing 8.3 aliases and the all-users context must be handled as well.
    'GetFullPathName /SHORT $0 "$PROGRAMFILES"\nPush $0\nCall GC_IsSafeInstallPath\nPop $0\n' +
    `FileWrite $9 "short:$0$\\r$\\n"\nSetShellVarContext all\nStrCpy $installMode all\nStrCpy $8 "$APPDATA"\nPush "$DESKTOP"\n` +
    'Call GC_IsSafeInstallPath\nPop $0\nFileWrite $9 "allDesktop:$0$\\r$\\n"\n' +
    'StrCmp $8 "$APPDATA" 0 +2\nFileWrite $9 "context:all$\\r$\\n"\n' +
    'StrCpy $INSTDIR "D:\\O\'Connor\\App"\n!insertmacro GC_FIND_PROCESS $R0 fixture\n' +
    'FileWrite $9 "restored:$INSTDIR$\\r$\\n"\n' +
    'nsExec::Exec `%SYSTEMROOT%\\System32\\cmd.exe /c exit 0`\nPop $0\nFileWrite $9 "legacyCmd:$0$\\r$\\n"\n' +
    'nsExec::Exec `"$SYSDIR\\cmd.exe" /c exit 0`\nPop $0\nFileWrite $9 "safeCmd:$0$\\r$\\n"\n' +
    'nsExec::Exec `"$SYSDIR\\cmd.exe" /c ""$SYSDIR\\taskkill.exe" /?"`\n' +
    'Pop $0\nFileWrite $9 "quotedTaskkillHelp:$0$\\r$\\n"\n' +
    'nsExec::ExecToStack `"$SYSDIR\\cmd.exe" /c ""$SYSDIR\\cmd.exe" /d /c echo /im "GitConnector Desktop.exe" /fi "USERNAME eq fixture user""`\n' +
    'Pop $0\nPop $1\nFileWrite $9 "quotedArgsExit:$0$\\r$\\nquotedArgs:$1$\\r$\\n"\n' +
    'FileClose $9\nSectionEnd\n', 'utf8');
  const env = { ...process.env, TEMP: scratch, TMP: scratch };
  for (const key of Object.keys(env)) if (/^GITLAB_DIST_(READ_)?TOKEN$/i.test(key)) delete env[key];
  const compiled = spawnSync(compiler, ['/WX', '/V2', harness], { env, cwd: scratch, windowsHide: true,
    encoding: 'utf8', timeout: 60000, maxBuffer: 64 * 1024 });
  assert.equal(compiled.status, 0, `NSIS guard fixture failed: ${(compiled.stderr || compiled.stdout || '').slice(-4000)}`);
  const executed = spawnSync(executable, ['/S'], { env, cwd: scratch, windowsHide: true, timeout: 60000,
    encoding: 'utf8', maxBuffer: 16 * 1024 });
  assert.equal(executed.status, 0, `native path fixture failed: ${executed.error?.message || executed.stderr || ''}`);
  const results = new Map(fs.readFileSync(output, 'utf8').trim().split(/\r?\n/).map((line) =>
    [line.slice(0, line.indexOf(':')), line.slice(line.indexOf(':') + 1)]));
  cases.forEach(([candidate, expected], index) => assert.equal(results.get(String(index)), String(expected), candidate));
  assert.equal(results.get('short'), '0', '8.3 names cannot bypass known protected roots');
  assert.equal(results.get('allDesktop'), '0', 'shared desktop is protected');
  assert.equal(results.get('context'), 'all', 'guard preserves shell context');
  assert.equal(results.get('escaped'), "D:\\O''Connor\\App", 'single quotes are escaped for PowerShell');
  assert.equal(results.get('restored'), "D:\\O'Connor\\App", 'real install path is restored');
  assert.equal(results.get('safeCmd'), '0', 'native cmd path executes successfully');
  assert.equal(results.get('quotedTaskkillHelp'), '0', 'the exact nested executable quoting opens harmless taskkill help');
  assert.equal(results.get('quotedArgsExit'), '0', 'nested quoting preserves image/user-filter arguments');
  assert.equal(results.get('quotedArgs'), '/im "GitConnector Desktop.exe" /fi "USERNAME eq fixture user"');
  console.log(`PASS: ${cases.length + 9} native NSIS guard/process cases; legacy cmd result=${results.get('legacyCmd')} (${scratch})`);
  } finally {
    // Never leave broad-target junctions for a later recursive cache cleaner.
    // unlink removes only the link, not the contents of its target.
    for (const alias of guardAliases) if (fs.lstatSync(alias).isSymbolicLink()) fs.unlinkSync(alias);
  }
} else if (process.argv.includes('--nsis-guards')) {
  console.log('SKIP: native NSIS guard/process cases require Windows');
}
const {reportedChecks}=require('./packaged-coordination.test');
for(const [pattern,minimum] of [[/REGISTRY PUBLICATION: (\d+) checks passed/,35],
 [/scoped Git authentication (\d+) checks/,65],[/GitLab authentication (\d+) checks/,74]]) {
  const label=pattern.source.startsWith('REGISTRY')?'REGISTRY PUBLICATION: ':pattern.source.startsWith('scoped')?'scoped Git authentication ':'GitLab authentication ';
  const summary=n=>label+n+' checks'+(label.startsWith('REGISTRY')?' passed':'');
  assert(!reportedChecks(summary(minimum-1),pattern,minimum),'reduced assertion coverage must fail qualification');
  assert(reportedChecks(summary(minimum),pattern,minimum),'current assertion coverage must qualify');
  assert(reportedChecks(summary(minimum+1),pattern,minimum),'adding passing assertions must not cause a false failure');
  assert(!reportedChecks('',pattern,minimum),'missing assertion evidence must fail qualification');
}
console.log('ALL PASS: build compatibility, fuses, portable staging and cache override');
