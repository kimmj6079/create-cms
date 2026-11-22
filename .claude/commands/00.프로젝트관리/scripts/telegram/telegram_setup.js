#!/usr/bin/env node
'use strict';
// 개발PM 텔레그램 연동 설정 도구 — 00.프로젝트관리:telegram-연동 스킬이 호출한다. 설정은 PC 홈 ~/.cms-pm-bridge/config.json 의 telegram 항목.
//
//   node telegram_setup.js check
//       PC 설정(토큰·허용 사용자·중계·연결 목록) 상태를 JSON 으로. 토큰 값은 출력하지 않는다
//   node telegram_setup.js config --token 123:AA… [--users 111,222] [--relay user@host --relay-key ~/.ssh/key | --relay none]
//       토큰 검증(getMe) 후 저장. 이 PC 에서 api.telegram.org 가 막혀 있으면 --relay 가 필요하다
//   node telegram_setup.js chats
//       봇에 최근 온 메시지의 대화방·보낸 사람 ID 목록(허용 사용자·그룹 ID 찾기용). 브리지가 실행 중이면 409 로 실패한다
//   node telegram_setup.js link --abbr evnt --name "행사관리" --path "." [--chat <대화ID>]
//       프로젝트 폴더를 대화에 연결. 토픽을 켠 슈퍼그룹이면 프로젝트 토픽을 만들고, 1:1 대화면 그 대화 전체를 이 프로젝트에 쓴다.
//       --chat 을 빼면 저장된 그룹 → (허용 사용자가 1명이면) 그 사람과의 1:1 대화 순으로 고른다.
//       같은 폴더의 이전 연결(Slack 채널 포함)은 해제한다 — 폴더 1개 = 메신저 연결 1개
//   node telegram_setup.js install
//       브리지 파일(bridge.js·lib.js·telegram.js)을 PC 설정 폴더로 복사(갱신)
const fs = require('fs');
const os = require('os');
const path = require('path');
const { HOME, CONFIG_FILE, loadConfig, saveConfig, unlinkPath, installBridge } = require('../slack/lib');
const { createClient, probe } = require('./telegram');

function args() {
  const a = process.argv.slice(3);
  const o = {};
  for (let i = 0; i < a.length; i++) if (a[i].startsWith('--')) o[a[i].slice(2)] = a[i + 1], i++;
  return o;
}
const out = (o) => console.log(JSON.stringify(o, null, 2));
const expand = (p) => (p && p.startsWith('~') ? path.join(os.homedir(), p.slice(1)) : p);

function tgConfig(c) {
  c.telegram = c.telegram || {};
  const t = c.telegram;
  t.allowedUsers = (t.allowedUsers || []).map(String);
  t.projects = t.projects || {};
  return t;
}

function client(t) {
  if (!t.botToken) throw new Error('봇 토큰이 없습니다 — 먼저 config --token 을 실행하세요');
  return createClient({ botToken: t.botToken, relay: t.relay || null });
}

async function check() {
  const c = loadConfig();
  const t = tgConfig(c);
  const r = {
    configFile: CONFIG_FILE,
    hasToken: /^\d+:[\w-]+$/.test(t.botToken || ''),
    relay: t.relay ? t.relay.host : null,
    directReachable: await probe(),
    allowedUsers: t.allowedUsers,
    groupId: t.groupId || null,
    projects: t.projects,
    bridgeInstalled: fs.existsSync(path.join(HOME, 'telegram.js')) && fs.existsSync(path.join(HOME, 'bridge.js')),
  };
  if (r.hasToken) {
    try { const me = await client(t).call('getMe'); r.bot = `@${me.username}`; } catch (e) { r.tokenError = e.message; }
  }
  r.ready = r.hasToken && !r.tokenError && r.allowedUsers.length > 0;
  out(r);
}

async function config() {
  const o = args();
  const c = loadConfig();
  const t = tgConfig(c);
  if (o.token) t.botToken = o.token.trim();
  if (!/^\d+:[\w-]+$/.test(t.botToken || '')) throw new Error('봇 토큰 형식이 아닙니다(숫자:문자열) — @BotFather 가 준 토큰을 넣으세요');
  if (o.users) t.allowedUsers = o.users.split(',').map((s) => s.trim()).filter(Boolean);
  if (t.allowedUsers.some((u) => !/^\d+$/.test(u))) throw new Error('허용 사용자는 텔레그램 숫자 ID 여야 합니다 — chats 명령으로 확인');
  if (o.relay === 'none') delete t.relay;
  else if (o.relay) {
    const key = expand(o['relay-key']);
    if (!key || !fs.existsSync(key)) throw new Error('--relay-key 에 ssh 개인키 경로가 필요합니다');
    t.relay = { host: o.relay, key };
  }
  const notes = [];
  if (!t.relay && !(await probe())) notes.push('이 PC 에서 api.telegram.org 에 직접 연결되지 않습니다 — ssh 로 접속되는 서버가 있으면 --relay user@host --relay-key <키> 로 중계를 지정하세요');
  const me = await client(t).call('getMe');
  t.botId = me.id; t.botUsername = me.username;
  saveConfig(c);
  out({ saved: CONFIG_FILE, bot: `@${me.username}`, relay: t.relay ? t.relay.host : null, allowedUsers: t.allowedUsers, notes });
}

async function chats() {
  const t = tgConfig(loadConfig());
  let ups;
  try { ups = await client(t).call('getUpdates', { timeout: 0, allowed_updates: ['message', 'my_chat_member'] }); } catch (e) {
    if (e.tgCode === 409) throw new Error('브리지가 메시지를 받고 있어 조회할 수 없습니다(409) — 브리지를 잠시 끄고 다시 실행하세요');
    throw e;
  }
  const chatMap = new Map(); const users = new Map();
  for (const u of ups) {
    const m = u.message || u.my_chat_member;
    if (!m) continue;
    const ch = m.chat;
    chatMap.set(ch.id, { id: ch.id, type: ch.type, title: ch.title || [ch.first_name, ch.last_name].filter(Boolean).join(' '), forum: !!ch.is_forum });
    if (m.from && !m.from.is_bot) users.set(m.from.id, { id: m.from.id, name: [m.from.first_name, m.from.last_name].filter(Boolean).join(' '), username: m.from.username || null });
  }
  out({ chats: [...chatMap.values()], users: [...users.values()], note: ups.length ? '' : '최근 메시지가 없습니다 — 봇 대화방(또는 그룹)에 아무 메시지나 보내고 다시 실행하세요' });
}

const USAGE = (name, abbr, kind) => [
  `✅ 개발PM 연결됨 — ${name} (${abbr})`,
  kind === 'topic' ? '이 토픽에 쓰는 메시지가 이 프로젝트의 개발PM 에게 갑니다.' : '이 대화에 쓰는 메시지가 이 프로젝트의 개발PM 에게 갑니다.',
  '• 새 메시지 = 새 업무',
  '• 봇 메시지에 답장(reply) = 같은 업무 이어서(질문에 대한 답 포함)',
  '• "상태" = 진행현황 / "중단" = 실행 중지',
  '• 파일 첨부는 20MB 까지, 결과 파일은 50MB 까지 이 대화로 옵니다',
  '• 실배포·로컬 외 DB 반영은 여기서 실행되지 않습니다 — PC 터미널 개발PM 으로 이어서 하세요',
].join('\n');

async function link() {
  const o = args();
  if (!o.abbr || !o.name || !o.path) throw new Error('--abbr, --name, --path 가 모두 필요합니다');
  const c = loadConfig();
  const t = tgConfig(c);
  const tg = client(t);
  const projectPath = path.resolve(o.path);
  const notes = [];

  let chatId = o.chat || t.groupId || (t.allowedUsers.length === 1 ? t.allowedUsers[0] : null);
  if (!chatId) throw new Error('연결할 대화를 정할 수 없습니다 — --chat <대화ID> 를 주세요(chats 명령으로 확인)');
  const chat = await tg.call('getChat', { chat_id: chatId });

  let target; let kind; let title;
  if (chat.type === 'private') {
    kind = 'private'; target = String(chat.id);
    title = `1:1 ${[chat.first_name, chat.last_name].filter(Boolean).join(' ')}`.trim();
    const prev = t.projects[target];
    if (prev && path.resolve(prev.path) !== projectPath) notes.push(`이 1:1 대화에 연결돼 있던 ${prev.name}(${prev.path}) 연결을 바꿉니다 — 1:1 대화는 프로젝트 1개만 쓸 수 있습니다. 여러 프로젝트면 토픽을 켠 그룹을 쓰세요`);
  } else if (chat.type === 'supergroup' && chat.is_forum) {
    kind = 'topic';
    const existing = Object.entries(t.projects).find(([k, p]) => k.startsWith(`${chat.id}:`) && path.resolve(p.path) === projectPath);
    if (existing) { target = existing[0]; title = existing[1].title; notes.push('이미 만든 토픽을 재사용합니다'); } else {
      const topicName = `${o.abbr} ${o.name}`.slice(0, 128);
      let topic;
      try { topic = await tg.call('createForumTopic', { chat_id: chat.id, name: topicName }); } catch (e) {
        throw new Error(`토픽을 만들지 못했습니다(${e.message}) — 봇을 그룹 관리자로 넣고 "토픽 관리" 권한을 주세요`);
      }
      target = `${chat.id}:${topic.message_thread_id}`;
      title = `${chat.title} / ${topicName}`;
    }
    t.groupId = chat.id;
  } else {
    throw new Error(`${chat.type} 대화는 쓸 수 없습니다 — 봇과의 1:1 대화, 또는 토픽(주제)을 켠 슈퍼그룹이어야 합니다`);
  }

  for (const r of unlinkPath(c, projectPath, `tg:${target}`)) notes.push(`이전 연결 해제: ${r}`);
  t.projects[target] = { path: projectPath, name: o.name, abbr: o.abbr, title, kind };
  saveConfig(c);

  const [cid, thread] = target.split(':');
  try {
    await tg.call('sendMessage', { chat_id: cid, ...(thread ? { message_thread_id: Number(thread) } : {}), text: USAGE(o.name, o.abbr, kind) });
  } catch (e) { notes.push(`안내 메시지 전송 실패: ${e.message}`); }
  out({ target, kind, title, projectPath, notes });
}

function install() {
  out(installBridge());
}

const cmd = process.argv[2];
const run = { check, config, chats, link, install }[cmd];
if (!run) { console.error('사용법: node telegram_setup.js check | config | chats | link | install'); process.exit(2); }
Promise.resolve(run()).catch((e) => { console.error(`[오류] ${e.message}`); process.exit(1); });
