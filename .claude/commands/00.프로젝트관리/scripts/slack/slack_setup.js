#!/usr/bin/env node
'use strict';
// 개발PM Slack 연동 설정 도구 — 00.프로젝트관리:slack-연동 스킬이 호출한다.
//
//   node slack_setup.js check
//       PC 설정(토큰·허용 사용자) 상태를 JSON 으로 출력. 토큰 값은 출력하지 않는다
//   node slack_setup.js config --app-token xapp-… --bot-token xoxb-… --users U111,U222
//       토큰·허용 사용자를 PC 설정에 저장하고 auth.test 로 봇 토큰을 검증
//   node slack_setup.js config --from doc/07.운영/073.Slack/slack-tokens.json
//       저장소에 보관한 토큰 파일로 같은 일을 한다(다른 PC 설정용)
//   node slack_setup.js channel --abbr evnt --name "행사관리" --path "."   (프로젝트 폴더에서 실행 — 절대경로로 바꿔 매핑에 저장)
//       비공개 채널 prj-{약어}-{프로젝트명} 생성(거부되면 prj-{약어}) → 설명 → 허용 사용자 초대 → 매핑 등록
//   node slack_setup.js add-user --id U333 [--name "홍길동"] [--note "행사관리 담당"]   (저장소 루트에서 실행)
//       허용 사용자 1명 추가 — PC 설정 + doc/07.운영/073.Slack/ 토큰 파일·README 명단(있으면) + 모든 프로젝트 채널 초대
//   node slack_setup.js install
//       브리지 파일(bridge.js·lib.js)을 PC 설정 폴더로 복사(갱신)
const fs = require('fs');
const path = require('path');
const { HOME, CONFIG_FILE, loadConfig, saveConfig, slack } = require('./lib');

function args() {
  const a = process.argv.slice(3);
  const o = {};
  for (let i = 0; i < a.length; i++) if (a[i].startsWith('--')) o[a[i].slice(2)] = a[i + 1], i++;
  return o;
}

const out = (o) => console.log(JSON.stringify(o, null, 2));

async function check() {
  const c = loadConfig();
  const r = {
    configFile: CONFIG_FILE,
    hasAppToken: /^xapp-/.test(c.appToken || ''),
    hasBotToken: /^xoxb-/.test(c.botToken || ''),
    allowedUsers: c.allowedUsers,
    projects: c.projects,
    bridgeInstalled: fs.existsSync(path.join(HOME, 'bridge.js')),
  };
  if (r.hasBotToken) {
    try {
      const t = await slack(c.botToken, 'auth.test');
      r.workspace = t.team; r.botUserId = t.user_id;
    } catch (e) { r.botTokenError = e.slackError || e.message; }
  }
  r.ready = r.hasAppToken && r.hasBotToken && !r.botTokenError && r.allowedUsers.length > 0;
  out(r);
}

async function config() {
  const o = args();
  const c = loadConfig();
  if (o.from) { // 저장소에 보관한 토큰 파일(doc/07.운영/073.Slack/slack-tokens.json)에서 가져온다
    const f = JSON.parse(fs.readFileSync(o.from, 'utf8').replace(/^﻿/, ''));
    o['app-token'] = o['app-token'] || f.appToken;
    o['bot-token'] = o['bot-token'] || f.botToken;
    if (!o.users && f.allowedUsers && f.allowedUsers.length) o.users = f.allowedUsers.join(',');
  }
  if (o['app-token']) c.appToken = o['app-token'].trim();
  if (o['bot-token']) c.botToken = o['bot-token'].trim();
  if (o.users) c.allowedUsers = o.users.split(',').map((s) => s.trim()).filter(Boolean);
  if (c.appToken && !/^xapp-/.test(c.appToken)) throw new Error('앱 토큰은 xapp- 로 시작해야 합니다(Basic Information > App-Level Tokens)');
  if (c.botToken && !/^xoxb-/.test(c.botToken)) throw new Error('봇 토큰은 xoxb- 로 시작해야 합니다(OAuth & Permissions)');
  if (c.allowedUsers.some((u) => !/^[UW][A-Z0-9]+$/.test(u))) throw new Error('허용 사용자는 Slack 멤버 ID(U로 시작)여야 합니다 — 프로필 > ⋮ > 멤버 ID 복사');
  const t = await slack(c.botToken, 'auth.test');
  saveConfig(c);
  out({ saved: CONFIG_FILE, workspace: t.team, botUserId: t.user_id, allowedUsers: c.allowedUsers });
}

// Slack 채널 이름 규칙에 맞게 정리 — 소문자, 공백·허용 안 되는 기호는 '-', 80자 이하
function channelName(abbr, name) {
  const norm = (s) => s.toLowerCase().replace(/[\s().,\/\\[\]{}'"!?@#$%^&*+=:;<>|~`]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '');
  return `prj-${norm(abbr)}${name ? '-' + norm(name) : ''}`.slice(0, 80).replace(/-$/, '');
}

async function findChannel(token, name) {
  let cursor;
  do {
    const r = await slack(token, 'conversations.list', { types: 'private_channel,public_channel', limit: 200, cursor, exclude_archived: true });
    const hit = r.channels.find((ch) => ch.name === name);
    if (hit) return hit;
    cursor = r.response_metadata && r.response_metadata.next_cursor;
  } while (cursor);
  return null;
}

async function channel() {
  const o = args();
  if (!o.abbr || !o.name || !o.path) throw new Error('--abbr, --name, --path 가 모두 필요합니다');
  const c = loadConfig();
  if (!c.botToken) throw new Error('봇 토큰이 없습니다 — 먼저 config 를 실행하세요');
  const projectPath = path.resolve(o.path);
  const preferred = channelName(o.abbr, o.name);
  const fallback = channelName(o.abbr, '');
  const notes = [];

  let ch;
  for (const name of [preferred, fallback]) {
    try {
      ch = (await slack(c.botToken, 'conversations.create', { name, is_private: true })).channel;
      break;
    } catch (e) {
      if (e.slackError === 'name_taken') {
        ch = await findChannel(c.botToken, name);
        if (ch) { notes.push(`이미 있는 채널 #${name} 을 재사용합니다(봇이 멤버인 채널)`); break; }
        throw new Error(`#${name} 이 이미 있지만 봇이 볼 수 없는 채널입니다 — 그 채널에 개발PM 앱을 추가하거나 다른 약어를 쓰세요`);
      }
      if (/^invalid_name/.test(e.slackError || '') && name === preferred && preferred !== fallback) {
        notes.push(`Slack 이 #${preferred} 을 거부(${e.slackError}) — #${fallback} 로 만들고 프로젝트명은 채널 설명에 넣습니다`);
        continue;
      }
      throw e;
    }
  }

  const purpose = `${o.name} (${o.abbr}) 개발PM 채널 — 새 메시지=새 업무, 스레드 답장=이어서, "상태"=진행현황, "중단"=실행 중지`;
  try { await slack(c.botToken, 'conversations.setPurpose', { channel: ch.id, purpose }); } catch (e) { notes.push(`채널 설명 설정 실패: ${e.slackError}`); }
  if (c.allowedUsers.length) {
    try { await slack(c.botToken, 'conversations.invite', { channel: ch.id, users: c.allowedUsers.join(',') }); } catch (e) {
      if (e.slackError !== 'already_in_channel') notes.push(`사용자 초대 실패: ${e.slackError} — Slack 에서 직접 초대하세요`);
    }
  }

  // 같은 프로젝트 폴더에 연결돼 있던 이전 채널 매핑은 지운다(폴더 1개 = 채널 1개)
  for (const [id, p] of Object.entries(c.projects)) if (id !== ch.id && path.resolve(p.path) === projectPath) delete c.projects[id];
  c.projects[ch.id] = { path: projectPath, name: o.name, abbr: o.abbr, channelName: ch.name };
  saveConfig(c);
  out({ channelId: ch.id, channelName: ch.name, projectPath, notes });
}

// 허용 사용자 1명 추가 — PC 설정 + (있으면) 저장소 보관 파일·README 명단 + 등록된 모든 프로젝트 채널 초대
const TOKENS_FILE = 'doc/07.운영/073.Slack/slack-tokens.json';
const README_FILE = 'doc/07.운영/073.Slack/README.md';

async function addUser() {
  const o = args();
  const id = (o.id || '').trim();
  if (!/^[UW][A-Z0-9]+$/.test(id)) throw new Error('--id 는 Slack 멤버 ID(U로 시작)여야 합니다 — 프로필 > ⋮ > 멤버 ID 복사');
  const c = loadConfig();
  if (!c.botToken) throw new Error('봇 토큰이 없습니다 — 먼저 config 를 실행하세요');
  const notes = [];
  if (!c.allowedUsers.includes(id)) { c.allowedUsers.push(id); saveConfig(c); } else notes.push('PC 설정에 이미 있음');

  const changed = [];
  if (fs.existsSync(TOKENS_FILE)) {
    const t = JSON.parse(fs.readFileSync(TOKENS_FILE, 'utf8').replace(/^﻿/, ''));
    t.allowedUsers = t.allowedUsers || [];
    if (!t.allowedUsers.includes(id)) { t.allowedUsers.push(id); fs.writeFileSync(TOKENS_FILE, JSON.stringify(t, null, 2) + '\n'); changed.push(TOKENS_FILE); }
  }
  if (fs.existsSync(README_FILE)) {
    const lines = fs.readFileSync(README_FILE, 'utf8').split('\n');
    const start = lines.findIndex((l) => l.startsWith('## 1-1.'));
    if (start >= 0 && !lines.some((l) => l.includes(`\`${id}\``))) {
      let i = start + 1;
      while (i < lines.length && !lines[i].startsWith('| `U')) i++;      // 첫 데이터 행
      while (i < lines.length && lines[i].startsWith('| `')) i++;        // 마지막 데이터 행 다음
      const today = new Date().toISOString().slice(0, 10);
      lines.splice(i, 0, `| \`${id}\` | ${o.name || '-'} | ${today} | ${o.note || ''} |`);
      fs.writeFileSync(README_FILE, lines.join('\n'));
      changed.push(README_FILE);
    }
  }

  const invited = [];
  for (const [ch, p] of Object.entries(c.projects)) {
    try { await slack(c.botToken, 'conversations.invite', { channel: ch, users: id }); invited.push(`#${p.channelName}`); } catch (e) {
      if (e.slackError === 'already_in_channel') invited.push(`#${p.channelName}(이미 멤버)`);
      else notes.push(`#${p.channelName} 초대 실패: ${e.slackError} — Slack 에서 직접 초대하세요(워크스페이스 멤버인지 확인)`);
    }
  }
  out({ added: id, allowedUsers: c.allowedUsers, changedFiles: changed, invited, notes });
}

function install() {
  fs.mkdirSync(HOME, { recursive: true });
  for (const f of ['bridge.js', 'lib.js']) fs.copyFileSync(path.join(__dirname, f), path.join(HOME, f));
  out({ installed: HOME, start: `node "${path.join(HOME, 'bridge.js')}"` });
}

const cmd = process.argv[2];
const run = { check, config, channel, install, 'add-user': addUser }[cmd];
if (!run) { console.error('사용법: node slack_setup.js check | config | channel | install | add-user'); process.exit(2); }
Promise.resolve(run()).catch((e) => { console.error(`[오류] ${e.message}`); process.exit(1); });
