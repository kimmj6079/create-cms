'use strict';
// 개발PM Slack 연동 공용 모듈 — 설정·상태 파일과 Slack Web API 호출 (npm 의존성 없음, Node 18+ fetch)
//
// 설정은 저장소가 아니라 PC 홈 폴더에 둔다: 토큰이 들어 있고, 브리지 하나가 이 PC의 여러 프로젝트를
// 담당하기 때문이다(채널ID → 프로젝트 폴더 매핑). 위치는 환경변수 CMS_PM_BRIDGE_HOME 으로 바꿀 수 있다.
const fs = require('fs');
const os = require('os');
const path = require('path');

const HOME = process.env.CMS_PM_BRIDGE_HOME || path.join(os.homedir(), '.cms-pm-bridge');
const CONFIG_FILE = path.join(HOME, 'config.json');
const STATE_FILE = path.join(HOME, 'state.json');
const LOG_FILE = path.join(HOME, 'bridge.log');

function readJson(file, fallback) {
  if (!fs.existsSync(file)) return fallback;
  // PowerShell 5.1 이 붙인 BOM 이 있어도 읽히게 한다
  return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, ''));
}

function writeJson(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', 'utf8'); // BOM 없음
  fs.renameSync(tmp, file);
}

function loadConfig() {
  const c = readJson(CONFIG_FILE, {});
  c.allowedUsers = c.allowedUsers || [];
  c.projects = c.projects || {};
  return c;
}

const saveConfig = (c) => writeJson(CONFIG_FILE, c);
const loadState = () => Object.assign({ threads: {}, lastSeen: {} }, readJson(STATE_FILE, {}));
const saveState = (s) => writeJson(STATE_FILE, s);

function log(...args) {
  const line = `[${new Date().toISOString()}] ${args.join(' ')}`;
  console.log(line);
  try { fs.mkdirSync(HOME, { recursive: true }); fs.appendFileSync(LOG_FILE, line + '\n'); } catch (_) { /* 로그 실패는 무시 */ }
}

// Slack Web API — 실패(ok:false)는 예외로 던진다. err.slackError 에 Slack 오류 코드가 들어간다
async function slack(token, method, body) {
  const res = await fetch(`https://slack.com/api/${method}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json; charset=utf-8' },
    body: JSON.stringify(body || {}),
  });
  const data = await res.json();
  if (!data.ok) {
    const err = new Error(`${method} 실패: ${data.error}`);
    err.slackError = data.error;
    throw err;
  }
  return data;
}

// JSON 본문을 받지 않는 메서드(files.getUploadURLExternal 등)용 — form-urlencoded 로 보낸다
async function slackForm(token, method, params) {
  const res = await fetch(`https://slack.com/api/${method}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params).toString(),
  });
  const data = await res.json();
  if (!data.ok) {
    const err = new Error(`${method} 실패: ${data.error}`);
    err.slackError = data.error;
    throw err;
  }
  return data;
}

// 프로젝트 폴더 1개 = 메신저 연결 1개(Slack 채널 또는 텔레그램 대화·토픽). 새로 연결할 때 같은 폴더의 다른 연결을 지운다.
// keep: 남길 연결 키(Slack 채널ID 또는 'tg:' + 텔레그램 대상키). 지운 연결 설명 목록을 돌려준다.
function unlinkPath(c, projectPath, keep) {
  const same = (p) => path.resolve(p.path) === path.resolve(projectPath);
  const removed = [];
  for (const [id, p] of Object.entries(c.projects || {})) if (id !== keep && same(p)) { delete c.projects[id]; removed.push(`Slack #${p.channelName || id}`); }
  const t = c.telegram && c.telegram.projects;
  for (const [id, p] of Object.entries(t || {})) if (`tg:${id}` !== keep && same(p)) { delete t[id]; removed.push(`텔레그램 ${p.title || id}`); }
  return removed;
}

// 브리지 파일을 PC 설정 폴더로 복사(갱신) — 저장소의 scripts/slack·scripts/telegram 에서만 부른다
function installBridge() {
  fs.mkdirSync(HOME, { recursive: true });
  const src = {
    'bridge.js': path.join(__dirname, 'bridge.js'),
    'lib.js': path.join(__dirname, 'lib.js'),
    'telegram.js': path.join(__dirname, '..', 'telegram', 'telegram.js'),
  };
  for (const [name, from] of Object.entries(src)) fs.copyFileSync(from, path.join(HOME, name));
  return { installed: HOME, files: Object.keys(src), start: `node "${path.join(HOME, 'bridge.js')}"` };
}

module.exports = { HOME, CONFIG_FILE, STATE_FILE, LOG_FILE, loadConfig, saveConfig, loadState, saveState, log, slack, slackForm, unlinkPath, installBridge };
