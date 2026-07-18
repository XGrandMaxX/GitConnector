'use strict';

/**
 * Stores the app's update-download token, but ONLY after proving it works.
 *
 * This exists because the failure it prevents is expensive and silent: a token that
 * does not work still builds and publishes fine, and every installed client then fails
 * to update forever - with the bad value baked into their binary. Testing before
 * storing turns that into a five-second loop.
 *
 * The token is never printed and never leaves this machine except as an auth header to
 * gitlab.com.
 *
 * Run: node build/set-read-token.js     (or set-read-token.bat from the repo root)
 */

const https = require('https');
const path = require('path');
const readline = require('readline');
const { execFileSync } = require('child_process');
const { URL } = require('url');
const { authHeader, tokenProblem } = require('./upload-gitlab');

const FEED = require(path.join(__dirname, '..', 'package.json')).build.publish.url;

function ask(q) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((res) => rl.question(q, (a) => { rl.close(); res(a.trim()); }));
}

function fetchFeed(token) {
  return new Promise((res) => {
    const u = new URL((FEED.endsWith('/') ? FEED : FEED + '/') + 'latest.yml');
    https
      .get({ hostname: u.hostname, path: u.pathname, headers: authHeader(token) }, (r) => {
        let b = '';
        r.on('data', (d) => (b += d));
        r.on('end', () => res({ status: r.statusCode, body: b }));
      })
      .on('error', (e) => res({ status: 0, body: e.message }));
  });
}

async function main() {
  console.log('\n  Вставь ПАРОЛЬ deploy-токена (начинается на gldt-).');
  console.log('  Взять: dist-проект > Settings > Repository > Deploy tokens > Add token,');
  console.log('  область read_package_registry. Пароль показывается только один раз.\n');
  const token = await ask('  Токен: ');

  const shape = tokenProblem(token);
  if (shape) {
    console.log(`\n  Не похоже на токен: ${shape}.\n  Ничего не сохранено.\n`);
    process.exitCode = 1;
    return;
  }

  process.stdout.write('  Проверяю доступ к каналу обновлений... ');
  const r = await fetchFeed(token);
  if (r.status === 200) {
    const v = /^version:\s*(.+)$/m.exec(r.body);
    console.log(`ok (в канале версия ${v ? v[1].trim() : '?'})`);
  } else if (r.status === 404) {
    console.log('ok (канал пока пуст - это первый релиз)');
  } else {
    console.log(`ОТКАЗ, HTTP ${r.status}`);
    console.log('\n  Токен НЕ сохранён - он бы сломал обновления у всех.');
    console.log('  Проверь, что токен создан в ТОМ ЖЕ проекте, куда публикуются релизы:');
    console.log('    ' + FEED);
    console.log('  и что у него стоит область read_package_registry.\n');
    process.exitCode = 1;
    return;
  }

  execFileSync('setx', ['GITLAB_DIST_READ_TOKEN', token], { stdio: 'ignore' });
  console.log('\n  Сохранено в GITLAB_DIST_READ_TOKEN.');
  console.log('  ВАЖНО: открой НОВОЕ окно консоли - в текущем старое значение.\n');
}

main();
