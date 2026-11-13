#!/usr/bin/env node
'use strict';
// 개발PM Slack 브리지 — PC 에 상주하며 Slack 프로젝트 채널의 메시지를 개발PM 세션으로 전달한다.
//
//   Slack(Socket Mode) ──메시지──▶ 브리지 ──▶ claude -p --agent 00.개발PM-에이전트 (프로젝트 폴더에서)
//                     ◀──스레드 답글── 브리지 ◀── 결과(JSON)
//
// - 포트를 열지 않는다. 브리지가 Slack 으로 나가는 WebSocket 연결만 맺는다(Node 22+ 내장 WebSocket).
// - 새 메시지 = 새 업무(세션), 스레드 답장 = 같은 세션 --resume. "상태"·"중단"은 Claude 없이 처리.
// - PC 전체에서 한 번에 1건만 실행한다(8080·Tomcat·빌드를 프로젝트끼리 공유).
// - -p 모드라 hook 의 ask(DB 쓰기·배포·되돌릴 수 없는 git)는 자동 거부된다 → permission_denials 를 스레드에 알린다.
// - 꺼져 있던 동안 온 메시지는 실행하지 않고, 시작할 때 채널에 건수만 알린다.
// - 첨부 파일은 프로젝트의 doc/00.관리/PM/slack/{스레드ts}/받은파일/ 에 내려받아 경로를 프롬프트에 넣고,
//   실행이 끝나면 같은 폴더의 보낼파일.txt 에 적힌 파일(프로젝트 안 경로만)을 스레드에 올린 뒤 목록을 지운다.
//   PM 은 Bash 가 없어 파일을 복사할 수 없지만 doc/00.관리/PM/ 아래 목록은 쓸 수 있으므로 "경로 목록" 방식이다.
// - 같은 Slack 앱에 브리지가 두 개 붙으면 이벤트가 나뉘므로 PC 안에서는 잠금 파일로 1개만 띄운다
//   (다른 PC·서버와의 중복은 막지 못한다 — 서버로 옮기면 PC 쪽 브리지를 끈다).
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { HOME, loadConfig, loadState, saveState, log, slack, slackForm } = require('./lib');

const AGENT = '00.개발PM-에이전트';
const CLAUDE = process.env.CMS_PM_CLAUDE || 'claude';
const MAX_RUN_MS = Number(process.env.CMS_PM_MAX_RUN_MIN || 360) * 60 * 1000; // 기본 6시간
const CHUNK = 3500; // Slack 메시지 1건 권장 길이
const LOCK = path.join(HOME, 'bridge.lock');
const SLACK_DIR = 'doc/00.관리/PM/slack'; // 프로젝트 루트 기준 — PM 쓰기 범위(doc/00.관리/PM/) 안
const MAX_FILE = 200 * 1024 * 1024;
const SCOPE_HINT = 'Slack 앱에 files:read·files:write 권한이 없으면 OAuth & Permissions 에서 추가 후 Reinstall 하세요';

let config = loadConfig();
const state = loadState();
const queue = [];          // { channel, threadTs, text, user, attachments }
let running = null;        // { job, child, startedAt }
const seenEvents = new Set();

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

// ── Slack 게시 ────────────────────────────────────────────────────────────
async function post(channel, threadTs, text) {
  for (let i = 0; i < text.length || i === 0; i += CHUNK) {
    await slack(config.botToken, 'chat.postMessage', { channel, thread_ts: threadTs, text: text.slice(i, i + CHUNK) || '(빈 응답)' });
  }
}
const safePost = (c, t, x) => post(c, t, x).catch((e) => log('게시 실패', c, e.message));

// ── 첨부 파일 받기·결과 파일 올리기 ─────────────────────────────────────
const threadDir = (project, threadTs) => path.join(project.path, SLACK_DIR, threadTs);
const rel = (project, abs) => path.relative(project.path, abs).split(path.sep).join('/');

async function downloadFiles(project, threadTs, files) {
  const dir = path.join(threadDir(project, threadTs), '받은파일');
  fs.mkdirSync(dir, { recursive: true });
  const saved = [];
  for (let f of files) {
    if (!f.url_private_download) f = (await slackForm(config.botToken, 'files.info', { file: f.id })).file; // 이벤트에 정보가 덜 온 경우
    if (f.size > MAX_FILE) throw new Error(`${f.name} 이 너무 큽니다(${Math.round(f.size / 1048576)}MB)`);
    const res = await fetch(f.url_private_download, { headers: { Authorization: `Bearer ${config.botToken}` } });
    // 권한이 없으면 Slack 은 오류 대신 로그인 HTML 을 준다
    if (!res.ok || /text\/html/.test(res.headers.get('content-type') || '')) throw new Error(`${f.name} 다운로드 실패(HTTP ${res.status}) — ${SCOPE_HINT}`);
    const file = path.join(dir, path.basename(f.name || f.id).replace(/[\\/:*?"<>|]/g, '_'));
    fs.writeFileSync(file, Buffer.from(await res.arrayBuffer()));
    saved.push(rel(project, file));
  }
  return saved;
}

async function uploadFile(channel, threadTs, file) {
  const buf = fs.readFileSync(file);
  const name = path.basename(file);
  const { upload_url, file_id } = await slackForm(config.botToken, 'files.getUploadURLExternal', { filename: name, length: String(buf.length) });
  const res = await fetch(upload_url, { method: 'POST', body: buf });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  await slackForm(config.botToken, 'files.completeUploadExternal', { files: JSON.stringify([{ id: file_id, title: name }]), channel_id: channel, thread_ts: threadTs });
}

// 보낼파일.txt — 프로젝트 루트 기준 경로를 한 줄에 하나. 프로젝트 밖·없는 파일은 올리지 않고 알린다
async function sendResultFiles(project, channel, threadTs) {
  const list = path.join(threadDir(project, threadTs), '보낼파일.txt');
  if (!fs.existsSync(list)) return;
  const lines = fs.readFileSync(list, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/)
    .map((l) => l.trim().replace(/^[-*]\s+/, '').replace(/^`|`$/g, '')).filter((l) => l && !l.startsWith('#'));
  fs.unlinkSync(list); // 이어지는 턴에서 같은 파일을 다시 올리지 않게
  const problems = [];
  for (const l of lines) {
    const abs = path.resolve(project.path, l);
    const r = path.relative(project.path, abs);
    if (r.startsWith('..') || path.isAbsolute(r)) { problems.push(`${l}: 프로젝트 폴더 밖`); continue; }
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) { problems.push(`${l}: 파일 없음`); continue; }
    if (fs.statSync(abs).size > MAX_FILE) { problems.push(`${l}: 너무 큼`); continue; }
    try { await uploadFile(channel, threadTs, abs); log('파일 올림', project.name, l); } catch (e) {
      problems.push(`${l}: 업로드 실패(${e.slackError || e.message})${e.slackError === 'missing_scope' ? ' — ' + SCOPE_HINT : ''}`);
    }
  }
  if (problems.length) await safePost(channel, threadTs, `⚠ 결과 파일 일부를 올리지 못했습니다\n${problems.map((p) => '• ' + p).join('\n')}`);
}

// ── "상태" — 진행대장 머리 줄 요약 ────────────────────────────────────────
function ledgerStatus(projectPath) {
  const dir = path.join(projectPath, 'doc', '00.관리', 'PM');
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
    return `• *${f.replace('_진행현황.md', '')}* — ${st.slice(0, 200)}${rows.length ? `\n   태스크 ${rows.length}건: ${summary}` : ''}`;
  }).join('\n');
}

function statusText(channel) {
  const p = config.projects[channel];
  const now = running ? `실행 중: ${config.projects[running.job.channel].name} (${Math.round((Date.now() - running.startedAt) / 60000)}분 경과)` : '실행 중인 업무 없음';
  return `${now} · 대기 ${queue.length}건\n${ledgerStatus(p.path)}`;
}

// ── 실행 ──────────────────────────────────────────────────────────────────
function enqueue(job) {
  queue.push(job);
  const pos = queue.length + (running ? 1 : 0);
  safePost(job.channel, job.threadTs, pos > 1 ? `⏳ 접수 — 앞에 ${pos - 1}건이 있어 대기합니다(PC 전체에서 한 번에 1건 실행).` : '▶ 접수 — 개발PM이 시작합니다.');
  pump();
}

function pump() {
  if (running || !queue.length) return;
  const job = queue.shift();
  const project = config.projects[job.channel];
  const key = `${job.channel}:${job.threadTs}`;
  const sessionId = state.threads[key] && state.threads[key].sessionId;
  const args = ['-p', '--agent', AGENT, '--output-format', 'json'];
  if (sessionId) args.push('--resume', sessionId);
  const outList = `${SLACK_DIR}/${job.threadTs}/보낼파일.txt`;
  const prompt = `[Slack 모드] 보낸 사람 <@${job.user}>\n\n${job.text || '(본문 없음 — 파일만 첨부)'}`
    + (job.attachments.length ? `\n\n[첨부 파일] 브리지가 프로젝트 루트 기준 아래 경로에 저장했다:\n${job.attachments.map((a) => '- ' + a).join('\n')}` : '')
    + `\n\n[결과 파일] Slack 으로 돌려보낼 파일이 있으면 프로젝트 루트 기준 경로를 한 줄에 하나씩 ${outList} 에 적고 턴을 끝낸다 — 브리지가 이 스레드에 올린다.`;

  log('실행', project.name, sessionId ? `resume ${sessionId}` : '새 세션', JSON.stringify(job.text.slice(0, 80)));
  let child;
  try {
    child = spawn(CLAUDE, args, { cwd: project.path, windowsHide: true });
  } catch (e) {
    safePost(job.channel, job.threadTs, `❌ claude 실행 실패: ${e.message}`);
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
    const stopped = running && running.stopped;
    running = null;
    let r = null;
    try { r = JSON.parse(stdout.trim().split(/\r?\n/).pop()); } catch (_) { /* JSON 아님 */ }
    if (r && r.session_id) {
      state.threads[key] = { sessionId: r.session_id, project: project.name, updatedAt: new Date().toISOString() };
      saveState(state);
    }
    let msg;
    if (stopped) msg = '⏹ 중단했습니다. 이 스레드에 답장하면 같은 세션으로 이어 갑니다.';
    else if (!r) msg = `❌ 개발PM 실행 오류(종료코드 ${code})\n\`\`\`${(stderr || stdout).slice(-1500)}\`\`\``;
    else {
      msg = (r.is_error ? '❌ ' : '') + (r.result || '(응답 없음)');
      const denials = (r.permission_denials || []).map((d) => `• ${d.tool_name}: ${(d.tool_input && (d.tool_input.command || d.tool_input.file_path)) || ''}`.slice(0, 300));
      if (denials.length) msg += `\n\n⚠ *Slack 실행에서는 확인이 필요한 작업이 자동 거부됐습니다* — PC 터미널에서 \`개발PM\` 으로 이어서 처리하세요.\n${denials.join('\n')}`;
    }
    log('종료', project.name, `code=${code}`, r ? `cost=$${(r.total_cost_usd || 0).toFixed(2)}` : '');
    await safePost(job.channel, job.threadTs, msg);
    await sendResultFiles(project, job.channel, job.threadTs).catch((e) => log('결과 파일 처리 실패', e.message));
    pump();
  });
}

// ── 이벤트 처리 ──────────────────────────────────────────────────────────
async function onMessage(ev) {
  if (ev.type !== 'message' || (ev.subtype && ev.subtype !== 'file_share') || ev.bot_id || !ev.user) return; // 수정·삭제·봇 메시지 제외(파일 첨부는 받는다)
  config = loadConfig(); // 채널이 새로 등록됐을 수 있다
  if (!config.projects[ev.channel]) return;
  state.lastSeen[ev.channel] = ev.ts; saveState(state);
  const threadTs = ev.thread_ts || ev.ts;
  if (!config.allowedUsers.includes(ev.user)) {
    log('거부(허용 목록 밖)', ev.user, ev.channel);
    return safePost(ev.channel, threadTs, `🚫 <@${ev.user}> 님은 개발PM 명령 허용 목록에 없습니다.`);
  }
  const text = (ev.text || '').replace(/<@[A-Z0-9]+>/g, '').trim();
  const files = ev.files || [];
  if (!text && !files.length) return;

  if (!files.length && /^(상태|status)$/i.test(text)) return safePost(ev.channel, threadTs, statusText(ev.channel));
  if (!files.length && /^(중단|stop)$/i.test(text)) {
    if (running && running.job.channel === ev.channel) { running.stopped = true; running.child.kill(); return; }
    const before = queue.length;
    for (let i = queue.length - 1; i >= 0; i--) if (queue[i].channel === ev.channel && queue[i].threadTs === threadTs) queue.splice(i, 1);
    return safePost(ev.channel, threadTs, before !== queue.length ? '대기열에서 뺐습니다.' : '이 채널에서 실행 중인 업무가 없습니다.');
  }
  if (running && running.job.channel === ev.channel && running.job.threadTs === threadTs) {
    return safePost(ev.channel, threadTs, '⏳ 이 스레드 업무가 아직 실행 중입니다. 끝난 뒤 답장해 주세요("중단"으로 멈출 수 있습니다).');
  }
  let attachments = [];
  if (files.length) {
    try { attachments = await downloadFiles(config.projects[ev.channel], threadTs, files); } catch (e) {
      log('첨부 다운로드 실패', e.slackError || e.message);
      return safePost(ev.channel, threadTs, `❌ 첨부 파일을 받지 못해 실행하지 않았습니다: ${e.slackError === 'missing_scope' ? SCOPE_HINT : e.message}`);
    }
  }
  enqueue({ channel: ev.channel, threadTs, text, user: ev.user, attachments });
}

// 시작 시 — 꺼져 있던 동안 온 메시지는 실행하지 않고 건수만 알린다
async function reportMissed() {
  for (const ch of Object.keys(config.projects)) {
    const oldest = state.lastSeen[ch];
    if (!oldest) { state.lastSeen[ch] = String(Date.now() / 1000); continue; }
    try {
      const r = await slack(config.botToken, 'conversations.history', { channel: ch, oldest, limit: 100 });
      const missed = r.messages.filter((m) => (!m.subtype || m.subtype === 'file_share') && !m.bot_id && config.allowedUsers.includes(m.user));
      if (missed.length) {
        await post(ch, undefined, `🔌 브리지가 꺼져 있던 동안 온 메시지 ${missed.length}건은 실행하지 않았습니다. 필요하면 다시 보내 주세요.`);
        state.lastSeen[ch] = missed[0].ts;
      }
    } catch (e) { log('놓친 메시지 확인 실패', ch, e.message); }
  }
  saveState(state);
}

// ── Socket Mode 연결 ─────────────────────────────────────────────────────
async function connect() {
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
    onMessage(env.payload.event).catch((e) => log('처리 오류', e.stack || e.message));
  };
  ws.onclose = () => { log('연결 끊김 — 5초 후 재연결'); setTimeout(() => connect().catch(retry), 5000); };
  ws.onerror = (e) => log('WebSocket 오류', e.message || '');
}
const retry = (e) => { log('연결 실패:', e.message, '— 30초 후 재시도'); setTimeout(() => connect().catch(retry), 30000); };

async function main() {
  if (typeof WebSocket === 'undefined') { console.error('Node 22 이상이 필요합니다(내장 WebSocket).'); process.exit(1); }
  if (!config.appToken || !config.botToken) { console.error(`토큰이 없습니다 — /slack-연동 으로 설정하세요 (${HOME})`); process.exit(1); }
  if (!config.allowedUsers.length) { console.error('허용 사용자가 없습니다 — /slack-연동 으로 설정하세요'); process.exit(1); }
  acquireLock();
  log(`브리지 시작 — 프로젝트 ${Object.keys(config.projects).length}개, 허용 사용자 ${config.allowedUsers.length}명`);
  await reportMissed();
  await connect().catch(retry);
}

main();
