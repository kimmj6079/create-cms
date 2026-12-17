#!/usr/bin/env node
'use strict';
// 개발PM 메신저 브리지 — PC 에 상주하며 Slack 채널·텔레그램 대화(토픽)의 메시지를 개발PM 세션으로 전달한다.
//
//   Slack(Socket Mode) ─┐                 ┌─▶ claude -p --agent 00.개발PM-에이전트 (프로젝트 폴더에서)
//   텔레그램(getUpdates) ┴─메시지─▶ 브리지 ─┤
//                       ◀──답글── 브리지 ◀─┘  결과(JSON)
//
// - 포트를 열지 않는다. Slack 은 나가는 WebSocket(Node 22+ 내장), 텔레그램은 long polling(막힌 PC 는 ssh 중계 — telegram.js).
// - 프로젝트 폴더 1개 = 메신저 연결 1개(Slack 채널 또는 텔레그램 1:1 대화·그룹 토픽). 연결은 slack_setup·telegram_setup 이 정한다.
// - 새 메시지 = 새 업무(세션). 이어가기 — Slack 은 스레드 답장, 텔레그램은 봇 메시지에 답장(reply) → 같은 세션 --resume.
//   "상태"·"중단"은 Claude 없이 처리.
// - 메신저가 둘이어도 큐는 하나다 — PC 전체에서 한 번에 1건만 실행한다(8080·Tomcat·빌드를 프로젝트끼리 공유).
// - -p 모드라 hook 의 ask 는 사람에게 묻지 못하고 거부된다. 그래서 claude 에 CMS_PM_BRIDGE=1 을 넘기고
//   · DB 쓰기 확인(check_db_write_gate)은 hook 이 승인 폴더에 요청 파일을 남기고 기다린다 → 브리지가 업무 스레드에 묻고
//     허용 목록 사용자의 "승인"/"거절" 답을 결정 파일로 돌려준다(25분 안에 답이 없으면 거절 — hooks/lib/messenger_approval.js)
//   · 운영 배포·되돌릴 수 없는 git(check_deploy_gate)은 묻지 않고 거부한다 — PC 터미널에서만(2026-11-25 사용자 결정)
//   거부된 호출(permission_denials)은 답글로 알린다.
// - 꺼져 있던 동안 온 메시지는 실행하지 않고, 시작할 때 건수만 알린다.
// - 첨부 파일은 프로젝트의 doc/00.관리/008.PM/{slack|telegram}/{스레드}/받은파일/ 에 내려받아 경로를 프롬프트에 넣고,
//   실행이 끝나면 같은 폴더의 보낼파일.txt 에 적힌 파일(프로젝트 안 경로만)을 답글로 올린 뒤 목록을 지운다.
//   PM 은 Bash 가 없어 파일을 복사할 수 없지만 doc/00.관리/008.PM/ 아래 목록은 쓸 수 있으므로 "경로 목록" 방식이다.
// - 같은 Slack 앱·텔레그램 봇에 브리지가 두 개 붙으면 메시지가 나뉘거나(Slack) 409 로 막히므로(텔레그램)
//   PC 안에서는 잠금 파일로 1개만 띄운다(다른 PC·서버와의 중복은 막지 못한다 — 옮기면 이쪽 브리지를 끈다).
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { HOME, loadConfig, loadState, saveState, log, slack, slackForm } = require('./lib');
// 설치본(~/.cms-pm-bridge)은 같은 폴더, 저장소에서 바로 실행하면 scripts/telegram/
const { createClient } = require(fs.existsSync(path.join(__dirname, 'telegram.js')) ? './telegram' : '../telegram/telegram');

const AGENT = '00.개발PM-에이전트';
const CLAUDE = process.env.CMS_PM_CLAUDE || 'claude';
const MAX_RUN_MS = Number(process.env.CMS_PM_MAX_RUN_MIN || 360) * 60 * 1000; // 기본 6시간
const CHUNK = 3500; // 메시지 1건 길이(Slack 권장 4000·텔레그램 한도 4096 아래)
const LOCK = path.join(HOME, 'bridge.lock');
// 프로젝트 루트 기준 — PM 쓰기 범위 안. 브리지 하나가 여러 프로젝트를 맡으므로, 번호를 붙이기 전(2026-12-17)에 만든 프로젝트는 옛 폴더를 쓴다
const pmDir = (projectPath) =>
  ['doc/00.관리/008.PM', 'doc/00.관리/PM'].find((d) => fs.existsSync(path.join(projectPath, d))) || 'doc/00.관리/008.PM';
const MAX_FILE = 200 * 1024 * 1024;
const SCOPE_HINT = 'Slack 앱에 files:read·files:write 권한이 없으면 OAuth & Permissions 에서 추가 후 Reinstall 하세요';
// 메신저 승인 — hook(messenger_approval.js)과 주고받는 폴더. 한 번에 1건만 실행하므로 요청은 늘 실행 중인 업무의 것이다
const APPROVAL_DIR = path.join(HOME, 'approvals');
const APPROVAL_WAIT_SEC = Number(process.env.CMS_PM_APPROVAL_WAIT_MIN || 25) * 60; // settings.json 의 hook timeout(1800초)보다 짧게
const APPROVE_RE = /^(승인|허용|approve|ok|yes|y)$/i;
const REJECT_RE = /^(거절|거부|불허|reject|deny|no|n)(\s+(.+))?$/i;

let config = loadConfig();
const state = loadState();
state.tg = Object.assign({ offset: null, msgs: {} }, state.tg);
const queue = [];          // job: { via, key, thread, text, user, userLabel, attachments, project }
let running = null;        // { job, child, startedAt, stopped }
const seenEvents = new Set();
let tg = null;             // 텔레그램 클라이언트
const pendingApprovals = new Map(); // id → { job, req, postedAt }
// 결정을 쓴 요청 — hook 이 결정을 읽고 요청 파일을 지우기까지 잠깐 남아 있어, 그사이 다시 "승인 필요"를 올리지 않게 기억한다
const decidedApprovals = new Set();

// ── 잠금(이 PC 안에서 1개만) ─────────────────────────────────────────────
function acquireLock() {
  if (fs.existsSync(LOCK)) {
    const pid = Number(fs.readFileSync(LOCK, 'utf8'));
    try { process.kill(pid, 0); console.error(`이미 실행 중인 브리지가 있습니다(pid ${pid}). 종료하려면: Stop-Process -Id ${pid}`); process.exit(1); } catch (_) { /* 죽은 잠금 */ }
  }
  fs.mkdirSync(HOME, { recursive: true });
  fs.writeFileSync(LOCK, String(process.pid));
  const release = () => { try { if (Number(fs.readFileSync(LOCK, 'utf8')) === process.pid) fs.unlinkSync(LOCK); } catch (_) {} };
  process.on('exit', release);
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { if (running) running.child.kill(); process.exit(0); });
}

// ── Slack ────────────────────────────────────────────────────────────────
async function slackPost(channel, threadTs, text) {
  for (let i = 0; i < text.length || i === 0; i += CHUNK) {
    await slack(config.botToken, 'chat.postMessage', { channel, thread_ts: threadTs, text: text.slice(i, i + CHUNK) || '(빈 응답)' });
  }
}

async function slackUpload(channel, threadTs, file) {
  const buf = fs.readFileSync(file);
  const name = path.basename(file);
  const { upload_url, file_id } = await slackForm(config.botToken, 'files.getUploadURLExternal', { filename: name, length: String(buf.length) });
  const res = await fetch(upload_url, { method: 'POST', body: buf });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  await slackForm(config.botToken, 'files.completeUploadExternal', { files: JSON.stringify([{ id: file_id, title: name }]), channel_id: channel, thread_ts: threadTs });
}

async function slackDownload(f) {
  if (!f.url_private_download) f = (await slackForm(config.botToken, 'files.info', { file: f.id })).file; // 이벤트에 정보가 덜 온 경우
  if (f.size > MAX_FILE) throw new Error(`${f.name} 이 너무 큽니다(${Math.round(f.size / 1048576)}MB)`);
  const res = await fetch(f.url_private_download, { headers: { Authorization: `Bearer ${config.botToken}` } });
  // 권한이 없으면 Slack 은 오류 대신 로그인 HTML 을 준다
  if (!res.ok || /text\/html/.test(res.headers.get('content-type') || '')) throw new Error(`${f.name} 다운로드 실패(HTTP ${res.status}) — ${SCOPE_HINT}`);
  return { name: f.name || f.id, buf: Buffer.from(await res.arrayBuffer()) };
}

// ── 텔레그램 ─────────────────────────────────────────────────────────────
const tgTarget = (key) => { const [chat, thread] = key.split(':'); return { chat_id: chat, ...(thread ? { message_thread_id: Number(thread) } : {}) }; };

function rememberTg(key, messageId, root) {
  const chat = key.split(':')[0];
  state.tg.msgs[`${chat}:${messageId}`] = String(root);
  const keys = Object.keys(state.tg.msgs);
  if (keys.length > 2000) for (const k of keys.slice(0, 500)) delete state.tg.msgs[k];
  saveState(state);
}

// 답글 — root(업무 첫 메시지)에 reply 로 붙이고, 보낸 메시지ID → root 를 기억한다(사람이 거기에 답장하면 같은 업무)
async function tgPost(key, root, text) {
  for (let i = 0; i < text.length || i === 0; i += CHUNK) {
    const m = await tg.call('sendMessage', {
      ...tgTarget(key), text: text.slice(i, i + CHUNK) || '(빈 응답)',
      ...(root ? { reply_parameters: { message_id: Number(root), allow_sending_without_reply: true } } : {}),
      link_preview_options: { is_disabled: true },
    });
    if (root) rememberTg(key, m.message_id, root);
  }
}

async function tgUpload(key, root, file) {
  const t = tgTarget(key);
  const fields = { chat_id: t.chat_id, reply_parameters: JSON.stringify({ message_id: Number(root), allow_sending_without_reply: true }) };
  if (t.message_thread_id) fields.message_thread_id = t.message_thread_id;
  const m = await tg.sendDocument(fields, path.basename(file), fs.readFileSync(file));
  rememberTg(key, m.message_id, root);
}

// ── 메신저별 차이 ────────────────────────────────────────────────────────
const adapters = {
  slack: {
    label: 'Slack', dir: 'slack',
    post: (job, text) => slackPost(job.key, job.thread, text),
    upload: (job, file) => slackUpload(job.key, job.thread, file),
    header: (job) => `[Slack 모드] 보낸 사람 <@${job.user}>`,
    bold: (s) => `*${s}*`, code: (s) => `\`\`\`${s}\`\`\``, cmd: (s) => `\`${s}\``,
  },
  telegram: {
    label: '텔레그램', dir: 'telegram',
    post: (job, text) => tgPost(job.key, job.thread, text),
    upload: (job, file) => tgUpload(job.key, job.thread, file),
    header: (job) => `[텔레그램 모드] 보낸 사람 ${job.userLabel}(${job.user})`,
    bold: (s) => s, code: (s) => s, cmd: (s) => s,
  },
};
const safePost = (job, text) => adapters[job.via].post(job, text).catch((e) => log('게시 실패', job.via, job.key, e.message));

// ── 첨부 파일 받기·결과 파일 올리기 ─────────────────────────────────────
const threadDir = (job) => path.join(job.project.path, pmDir(job.project.path), adapters[job.via].dir, String(job.thread));
const rel = (project, abs) => path.relative(project.path, abs).split(path.sep).join('/');

// files: [{ name, get: async () => Buffer }]
async function saveFiles(job, files) {
  const dir = path.join(threadDir(job), '받은파일');
  fs.mkdirSync(dir, { recursive: true });
  const saved = [];
  for (const f of files) {
    const got = await f.get();
    const file = path.join(dir, path.basename(got.name || f.name).replace(/[\\/:*?"<>|]/g, '_'));
    fs.writeFileSync(file, got.buf);
    saved.push(rel(job.project, file));
  }
  return saved;
}

// 보낼파일.txt — 프로젝트 루트 기준 경로를 한 줄에 하나. 프로젝트 밖·없는 파일은 올리지 않고 알린다
async function sendResultFiles(job) {
  const project = job.project;
  const list = path.join(threadDir(job), '보낼파일.txt');
  if (!fs.existsSync(list)) return;
  const lines = fs.readFileSync(list, 'utf8').replace(/^﻿/, '').split(/\r?\n/)
    .map((l) => l.trim().replace(/^[-*]\s+/, '').replace(/^`|`$/g, '')).filter((l) => l && !l.startsWith('#'));
  fs.unlinkSync(list); // 이어지는 턴에서 같은 파일을 다시 올리지 않게
  const problems = [];
  for (const l of lines) {
    const abs = path.resolve(project.path, l);
    const r = path.relative(project.path, abs);
    if (r.startsWith('..') || path.isAbsolute(r)) { problems.push(`${l}: 프로젝트 폴더 밖`); continue; }
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) { problems.push(`${l}: 파일 없음`); continue; }
    if (fs.statSync(abs).size > MAX_FILE) { problems.push(`${l}: 너무 큼`); continue; }
    try { await adapters[job.via].upload(job, abs); log('파일 올림', project.name, l); } catch (e) {
      problems.push(`${l}: 업로드 실패(${e.slackError || e.message})${e.slackError === 'missing_scope' ? ' — ' + SCOPE_HINT : ''}`);
    }
  }
  if (problems.length) await safePost(job, `⚠ 결과 파일 일부를 올리지 못했습니다\n${problems.map((p) => '• ' + p).join('\n')}`);
}

// ── 메신저 승인 ───────────────────────────────────────────────────────────
// 명령에 섞인 비밀번호는 가린다(-pXXX, --password=, PASSWORD=, IDENTIFIED BY '…')
const maskSecrets = (s) => String(s)
  .replace(/(\s-p)(\S+)/g, '$1****')
  .replace(/(--password[= ])(\S+)/gi, '$1****')
  .replace(/((?:PASSWORD|PASSWD|PWD)\s*[=:]\s*)(\S+)/gi, '$1****')
  .replace(/(IDENTIFIED\s+BY\s+)('[^']*'|"[^"]*"|\S+)/gi, '$1****');

function clearApprovalDir() {
  fs.mkdirSync(APPROVAL_DIR, { recursive: true });
  for (const f of fs.readdirSync(APPROVAL_DIR)) { try { fs.unlinkSync(path.join(APPROVAL_DIR, f)); } catch (_) {} }
}

function writeDecision(id, decision, by, note) {
  try {
    fs.writeFileSync(path.join(APPROVAL_DIR, `${id}.decision.json`), JSON.stringify({ decision, by, note: note || '', at: new Date().toISOString() }));
  } catch (e) { log('승인 결정 쓰기 실패', id, e.message); }
  pendingApprovals.delete(id);
  decidedApprovals.add(id);
}

// 실행 중에 1.5초마다 — hook 이 남긴 새 요청을 업무 스레드에 묻는다
async function pollApprovals() {
  if (!running) return;
  let files = [];
  try { files = fs.readdirSync(APPROVAL_DIR).filter((f) => f.endsWith('.request.json')); } catch (_) { return; }
  // 요청 파일이 사라진(hook 이 끝난) 결정은 잊는다
  for (const id of decidedApprovals) if (!files.includes(`${id}.request.json`)) decidedApprovals.delete(id);
  for (const f of files) {
    const id = f.replace(/\.request\.json$/, '');
    if (pendingApprovals.has(id) || decidedApprovals.has(id)) continue;
    let req;
    try { req = JSON.parse(fs.readFileSync(path.join(APPROVAL_DIR, f), 'utf8')); } catch (_) { continue; } // 쓰는 중
    const job = running.job;
    const a = adapters[job.via];
    pendingApprovals.set(id, { job, req, postedAt: Date.now() });
    const how = job.via === 'slack' ? '이 스레드(또는 채널)에' : '이 대화에';
    const who = req.agentType ? ` · ${req.agentType}` : '';
    log('승인 요청', job.via, job.project.name, id, req.kind);
    await safePost(job, `🔐 ${a.bold(`승인 필요 — ${req.kind}`)}${who}\n사유: ${req.reason}\n명령:\n${a.code(maskSecrets(req.command).slice(0, 1500))}\n`
      + `${how} ${a.cmd('승인')} 또는 ${a.cmd('거절 [이유]')} 라고 보내 주세요(답장하지 않아도 됩니다) — ${Math.round((req.waitSec || APPROVAL_WAIT_SEC) / 60)}분 안에 답이 없으면 거절됩니다.`);
  }
}
setInterval(() => { pollApprovals().catch((e) => log('승인 확인 오류', e.message)); }, 1500);

/** 승인·거절 답이면 처리하고 true */
async function handleApprovalReply(job) {
  const ap = APPROVE_RE.test(job.text);
  const rj = REJECT_RE.exec(job.text);
  if (!ap && !rj) return false;
  // 같은 업무(스레드·답장)의 요청이 우선. 없으면 같은 대화(채널·텔레그램 대화)의 요청 — 1:1 대화에서 답장 없이 "승인"만 보내도 되게.
  // 한 번에 1건만 실행하므로 기다리는 요청은 늘 그 대화의 실행 중 업무 것이다(다른 대화의 요청에는 닿지 않는다)
  let mine = [...pendingApprovals.entries()].filter(([, p]) => sameThread(p.job, job));
  if (!mine.length) mine = [...pendingApprovals.entries()].filter(([, p]) => p.job.via === job.via && p.job.key === job.key);
  if (!mine.length) return false; // 기다리는 요청이 없으면 일반 메시지로
  const by = job.via === 'slack' ? job.user : `${job.userLabel}(${job.user})`;
  for (const [id] of mine) writeDecision(id, ap ? 'allow' : 'deny', by, rj && rj[3]);
  log(ap ? '승인' : '거절', job.via, job.project.name, by, mine.map(([id]) => id).join(','));
  await safePost(job, ap ? `✅ 승인했습니다(${mine.length}건) — 개발PM이 이어서 진행합니다.` : `⛔ 거절했습니다(${mine.length}건) — 그 작업은 하지 않습니다.`);
  return true;
}

// 업무가 끝났는데 답을 못 받은 요청은 거절로 닫는다(hook 이 살아 있으면 곧바로 끝난다)
function closeApprovals(job) {
  for (const [id, p] of pendingApprovals) if (p.job === job) writeDecision(id, 'deny', 'bridge', '업무가 끝나 거절');
}

// ── "상태" — 진행대장 머리 줄 요약 ────────────────────────────────────────
function ledgerStatus(projectPath, bold) {
  const dir = path.join(projectPath, pmDir(projectPath));
  if (!fs.existsSync(dir)) return '진행대장이 없습니다.';
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('_진행현황.md'))
    .map((f) => ({ f, t: fs.statSync(path.join(dir, f)).mtimeMs })).sort((a, b) => b.t - a.t).slice(0, 5);
  if (!files.length) return '진행대장이 없습니다.';
  return files.map(({ f }) => {
    const lines = fs.readFileSync(path.join(dir, f), 'utf8').split(/\r?\n/);
    const st = (lines.find((l) => l.startsWith('- 상태:')) || '- 상태: ?').replace('- 상태:', '').trim();
    const rows = lines.filter((l) => /^\|\s*\d+\s*\|/.test(l));
    const cnt = {};
    for (const r of rows) { const cells = r.split('|').map((s) => s.trim()); const s = cells[cells.length - 4] || '?'; cnt[s] = (cnt[s] || 0) + 1; }
    const summary = Object.entries(cnt).map(([k, v]) => `${k} ${v}`).join(' · ');
    return `• ${bold(f.replace('_진행현황.md', ''))} — ${st.slice(0, 200)}${rows.length ? `\n   태스크 ${rows.length}건: ${summary}` : ''}`;
  }).join('\n');
}

function statusText(job) {
  const now = running ? `실행 중: ${running.job.project.name} (${Math.round((Date.now() - running.startedAt) / 60000)}분 경과)` : '실행 중인 업무 없음';
  return `${now} · 대기 ${queue.length}건\n${ledgerStatus(job.project.path, adapters[job.via].bold)}`;
}

// ── 실행 ──────────────────────────────────────────────────────────────────
const sessionKey = (job) => (job.via === 'slack' ? `${job.key}:${job.thread}` : `tg:${job.key}:${job.thread}`);
const sameThread = (a, b) => a.via === b.via && a.key === b.key && String(a.thread) === String(b.thread);

function enqueue(job) {
  queue.push(job);
  const pos = queue.length + (running ? 1 : 0);
  safePost(job, pos > 1 ? `⏳ 접수 — 앞에 ${pos - 1}건이 있어 대기합니다(PC 전체에서 한 번에 1건 실행).` : '▶ 접수 — 개발PM이 시작합니다.');
  pump();
}

function pump() {
  if (running || !queue.length) return;
  const job = queue.shift();
  const a = adapters[job.via];
  const project = job.project;
  const key = sessionKey(job);
  const sessionId = state.threads[key] && state.threads[key].sessionId;
  const args = ['-p', '--agent', AGENT, '--output-format', 'json'];
  if (sessionId) args.push('--resume', sessionId);
  const outList = `${pmDir(job.project.path)}/${a.dir}/${job.thread}/보낼파일.txt`;
  const prompt = `${a.header(job)}\n\n${job.text || '(본문 없음 — 파일만 첨부)'}`
    + (job.attachments.length ? `\n\n[첨부 파일] 브리지가 프로젝트 루트 기준 아래 경로에 저장했다:\n${job.attachments.map((x) => '- ' + x).join('\n')}` : '')
    + `\n\n[결과 파일] ${a.label} 으로 돌려보낼 파일이 있으면 프로젝트 루트 기준 경로를 한 줄에 하나씩 ${outList} 에 적고 턴을 끝낸다 — 브리지가 이 대화에 올린다.`;

  log('실행', job.via, project.name, sessionId ? `resume ${sessionId}` : '새 세션', JSON.stringify(job.text.slice(0, 80)));
  let child;
  try {
    child = spawn(CLAUDE, args, {
      cwd: project.path, windowsHide: true,
      // 확인 hook 이 메신저 실행임을 알고 승인을 묻거나(DB 쓰기) 거부한다(운영 배포) — hooks/lib/messenger_approval.js
      env: { ...process.env, CMS_PM_BRIDGE: '1', CMS_PM_APPROVAL_DIR: APPROVAL_DIR, CMS_PM_APPROVAL_WAIT_SEC: String(APPROVAL_WAIT_SEC) },
    });
  } catch (e) {
    safePost(job, `❌ claude 실행 실패: ${e.message}`);
    return pump();
  }
  running = { job, child, startedAt: Date.now() };
  let stdout = ''; let stderr = '';
  child.stdout.on('data', (d) => { stdout += d; });
  child.stderr.on('data', (d) => { stderr += d; });
  child.on('error', (e) => { stderr += e.message; });
  child.stdin.end(prompt); // 프롬프트는 stdin 으로 — 한글·줄바꿈·따옴표를 인자 이스케이프 없이 넘긴다
  const timer = setTimeout(() => { running && running.child.kill(); }, MAX_RUN_MS);

  child.on('close', async (code) => {
    clearTimeout(timer);
    closeApprovals(job);
    const stopped = running && running.stopped;
    running = null;
    let r = null;
    try { r = JSON.parse(stdout.trim().split(/\r?\n/).pop()); } catch (_) { /* JSON 아님 */ }
    if (r && r.session_id) {
      state.threads[key] = { sessionId: r.session_id, project: project.name, updatedAt: new Date().toISOString() };
      saveState(state);
    }
    const again = job.via === 'slack' ? '이 스레드에 답장하면' : '이 메시지에 답장(reply)하면';
    let msg;
    if (stopped) msg = `⏹ 중단했습니다. ${again} 같은 세션으로 이어 갑니다.`;
    else if (!r) msg = `❌ 개발PM 실행 오류(종료코드 ${code})\n${a.code((stderr || stdout).slice(-1500))}`;
    else {
      msg = (r.is_error ? '❌ ' : '') + (r.result || '(응답 없음)');
      const denials = (r.permission_denials || []).map((d) => `• ${d.tool_name}: ${(d.tool_input && (d.tool_input.command || d.tool_input.file_path)) || ''}`.slice(0, 300));
      if (denials.length) msg += `\n\n⚠ ${a.bold('거부된 작업')} — 운영 배포·되돌릴 수 없는 git 은 ${a.label} 에서 하지 않고, DB 쓰기는 승인을 받지 못하면 거부됩니다. PC 터미널에서 ${a.cmd('개발PM')} 으로 이어서 처리하세요.\n${denials.join('\n')}`;
    }
    log('종료', job.via, project.name, `code=${code}`, r ? `cost=$${(r.total_cost_usd || 0).toFixed(2)}` : '');
    await safePost(job, msg);
    await sendResultFiles(job).catch((e) => log('결과 파일 처리 실패', e.message));
    pump();
  });
}

// 메신저 공통 — 명령 처리 후 큐에 넣는다. files: [{ name, get }]
async function dispatch(job, files) {
  if (!files.length && /^(상태|status)$/i.test(job.text)) return safePost(job, statusText(job));
  if (!files.length && /^(중단|stop)$/i.test(job.text)) {
    if (running && running.job.via === job.via && running.job.key === job.key) { running.stopped = true; running.child.kill(); return; }
    const before = queue.length;
    for (let i = queue.length - 1; i >= 0; i--) if (sameThread(queue[i], job)) queue.splice(i, 1);
    return safePost(job, before !== queue.length ? '대기열에서 뺐습니다.' : '여기서 실행 중인 업무가 없습니다.');
  }
  if (!files.length && await handleApprovalReply(job)) return;
  if (running && sameThread(running.job, job)) {
    return safePost(job, '⏳ 이 업무가 아직 실행 중입니다. 끝난 뒤 답장해 주세요("중단"으로 멈출 수 있습니다).');
  }
  if (files.length) {
    try { job.attachments = await saveFiles(job, files); } catch (e) {
      log('첨부 다운로드 실패', e.slackError || e.message);
      return safePost(job, `❌ 첨부 파일을 받지 못해 실행하지 않았습니다: ${e.slackError === 'missing_scope' ? SCOPE_HINT : e.message}`);
    }
  }
  enqueue(job);
}

// ── Slack 이벤트 ─────────────────────────────────────────────────────────
async function onSlackMessage(ev) {
  if (ev.type !== 'message' || (ev.subtype && ev.subtype !== 'file_share') || ev.bot_id || !ev.user) return; // 수정·삭제·봇 메시지 제외(파일 첨부는 받는다)
  config = loadConfig(); // 채널이 새로 등록됐을 수 있다
  const project = config.projects[ev.channel];
  if (!project) return;
  state.lastSeen[ev.channel] = ev.ts; saveState(state);
  const job = { via: 'slack', key: ev.channel, thread: ev.thread_ts || ev.ts, user: ev.user, userLabel: ev.user, text: '', attachments: [], project };
  if (!config.allowedUsers.includes(ev.user)) {
    log('거부(허용 목록 밖)', ev.user, ev.channel);
    return safePost(job, `🚫 <@${ev.user}> 님은 개발PM 명령 허용 목록에 없습니다.`);
  }
  job.text = (ev.text || '').replace(/<@[A-Z0-9]+>/g, '').trim();
  const files = (ev.files || []).map((f) => ({ name: f.name || f.id, get: () => slackDownload(f) }));
  if (!job.text && !files.length) return;
  return dispatch(job, files);
}

// 시작 시 — 꺼져 있던 동안 온 메시지는 실행하지 않고 건수만 알린다
async function reportMissedSlack() {
  for (const ch of Object.keys(config.projects)) {
    const oldest = state.lastSeen[ch];
    if (!oldest) { state.lastSeen[ch] = String(Date.now() / 1000); continue; }
    try {
      const r = await slack(config.botToken, 'conversations.history', { channel: ch, oldest, limit: 100 });
      const missed = r.messages.filter((m) => (!m.subtype || m.subtype === 'file_share') && !m.bot_id && config.allowedUsers.includes(m.user));
      if (missed.length) {
        await slackPost(ch, undefined, `🔌 브리지가 꺼져 있던 동안 온 메시지 ${missed.length}건은 실행하지 않았습니다. 필요하면 다시 보내 주세요.`);
        state.lastSeen[ch] = missed[0].ts;
      }
    } catch (e) { log('놓친 메시지 확인 실패', ch, e.message); }
  }
  saveState(state);
}

async function connectSlack() {
  const { url } = await slack(config.appToken, 'apps.connections.open');
  const ws = new WebSocket(url);
  ws.onopen = () => log('Slack 연결됨');
  ws.onmessage = (m) => {
    let env; try { env = JSON.parse(m.data); } catch (_) { return; }
    if (env.envelope_id) ws.send(JSON.stringify({ envelope_id: env.envelope_id })); // 3초 안에 ack
    if (env.type === 'disconnect') { log('Slack 이 재연결 요청:', env.reason); ws.close(); return; }
    if (env.type !== 'events_api') return;
    const id = env.payload && env.payload.event_id;
    if (id) { if (seenEvents.has(id)) return; seenEvents.add(id); if (seenEvents.size > 500) seenEvents.delete(seenEvents.values().next().value); }
    onSlackMessage(env.payload.event).catch((e) => log('처리 오류', e.stack || e.message));
  };
  ws.onclose = () => { log('Slack 연결 끊김 — 5초 후 재연결'); setTimeout(() => connectSlack().catch(retrySlack), 5000); };
  ws.onerror = (e) => log('Slack WebSocket 오류', e.message || '');
}
const retrySlack = (e) => { log('Slack 연결 실패:', e.message, '— 30초 후 재시도'); setTimeout(() => connectSlack().catch(retrySlack), 30000); };

// ── 텔레그램 이벤트 ──────────────────────────────────────────────────────
const tgName = (u) => [u.first_name, u.last_name].filter(Boolean).join(' ') || u.username || String(u.id);
const tgKeyOf = (m) => (m.is_topic_message && m.message_thread_id ? `${m.chat.id}:${m.message_thread_id}` : String(m.chat.id));

async function onTgUpdate(u) {
  state.tg.offset = u.update_id + 1; saveState(state);
  const m = u.message;
  if (!m || !m.from || m.from.is_bot) return;
  config = loadConfig(); // 연결이 새로 등록됐을 수 있다
  const t = config.telegram || {};
  const key = tgKeyOf(m);
  const project = (t.projects || {})[key];
  const allowed = (t.allowedUsers || []).map(String).includes(String(m.from.id));
  if (!project) {
    log('텔레그램 — 연결 안 된 대화', key, m.from.id);
    if (m.chat.type === 'private' && allowed) await tgPost(key, m.message_id, '이 대화는 아직 프로젝트에 연결돼 있지 않습니다 — PC 에서 /telegram-연동 을 실행하세요.').catch(() => {});
    return;
  }
  // 이어가기: 봇이 보낸 답글(또는 업무 첫 메시지)에 답장했으면 그 업무, 아니면 이 메시지가 새 업무
  let root = String(m.message_id);
  const rt = m.reply_to_message;
  if (rt && !rt.forum_topic_created) {
    const mapped = state.tg.msgs[`${m.chat.id}:${rt.message_id}`];
    if (mapped) root = mapped;
    else if (state.threads[`tg:${key}:${rt.message_id}`]) root = String(rt.message_id);
  }
  const job = { via: 'telegram', key, thread: root, user: String(m.from.id), userLabel: tgName(m.from), text: '', attachments: [], project };
  if (!allowed) {
    log('거부(허용 목록 밖)', m.from.id, key);
    return safePost(job, `🚫 ${tgName(m.from)}(${m.from.id}) 님은 개발PM 명령 허용 목록에 없습니다.`);
  }
  job.text = (m.text || m.caption || '').replace(t.botUsername ? new RegExp(`@${t.botUsername}\\b`, 'g') : /$^/, '').trim();
  const files = [];
  if (m.document) files.push({ name: m.document.file_name || `file_${m.message_id}`, get: async () => ({ name: m.document.file_name || `file_${m.message_id}`, buf: await tg.download(m.document.file_id) }) });
  if (m.photo && m.photo.length) { const p = m.photo[m.photo.length - 1]; files.push({ name: `photo_${m.message_id}.jpg`, get: async () => ({ name: `photo_${m.message_id}.jpg`, buf: await tg.download(p.file_id) }) }); }
  if (!job.text && !files.length) return;
  return dispatch(job, files);
}

async function startTelegram() {
  const t = config.telegram;
  tg = createClient({ botToken: t.botToken, relay: t.relay || null }, log);
  const me = await tg.call('getMe');
  log(`텔레그램 봇 @${me.username} — 연결 ${Object.keys(t.projects || {}).length}개${t.relay ? `, 중계 ${t.relay.host}` : ''}`);
  // 꺼져 있던 동안 온 메시지 — 실행하지 않고 대화별 건수만 알린다(처음 켤 때는 조용히 넘긴다)
  try {
    const first = state.tg.offset == null;
    const pending = await tg.call('getUpdates', { offset: state.tg.offset || 0, timeout: 0, allowed_updates: ['message'] });
    if (pending.length) {
      state.tg.offset = pending[pending.length - 1].update_id + 1;
      if (!first) {
        const cnt = {};
        const allowed = (t.allowedUsers || []).map(String);
        for (const p of pending) {
          const m = p.message;
          if (!m || !m.from || m.from.is_bot || !allowed.includes(String(m.from.id))) continue;
          const k = tgKeyOf(m);
          if ((t.projects || {})[k]) cnt[k] = (cnt[k] || 0) + 1;
        }
        for (const [k, n] of Object.entries(cnt)) await tgPost(k, null, `🔌 브리지가 꺼져 있던 동안 온 메시지 ${n}건은 실행하지 않았습니다. 필요하면 다시 보내 주세요.`).catch((e) => log('알림 실패', e.message));
      }
    } else if (first) state.tg.offset = 0;
    saveState(state);
  } catch (e) {
    log('텔레그램 놓친 메시지 확인 실패', e.message, e.tgCode === 409 ? '— 같은 봇으로 메시지를 받는 프로그램이 다른 곳에 있습니다' : '');
  }
  tg.startPolling(() => state.tg.offset || 0, onTgUpdate);
}
const retryTelegram = (e) => { log('텔레그램 시작 실패:', e.message, '— 30초 후 재시도'); setTimeout(() => startTelegram().catch(retryTelegram), 30000); };

async function main() {
  const slackOn = !!(config.appToken && config.botToken && config.allowedUsers.length);
  const t = config.telegram;
  const tgOn = !!(t && t.botToken && (t.allowedUsers || []).length);
  if (!slackOn && !tgOn) { console.error(`메신저 설정이 없습니다 — /slack-연동 또는 /telegram-연동 으로 설정하세요 (${HOME})`); process.exit(1); }
  if (slackOn && typeof WebSocket === 'undefined') { console.error('Slack 연결에는 Node 22 이상이 필요합니다(내장 WebSocket).'); process.exit(1); }
  acquireLock();
  clearApprovalDir(); // 지난 실행에서 남은 요청·결정 파일
  log(`브리지 시작 — Slack ${slackOn ? `채널 ${Object.keys(config.projects).length}개` : '꺼짐'}, 텔레그램 ${tgOn ? `연결 ${Object.keys(t.projects || {}).length}개` : '꺼짐'}`);
  if (slackOn) { await reportMissedSlack(); connectSlack().catch(retrySlack); }
  if (tgOn) startTelegram().catch(retryTelegram);
}

main();
