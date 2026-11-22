'use strict';
// 개발PM 텔레그램 연동 공용 모듈 — Bot API 호출·파일 주고받기·메시지 수신(long polling). npm 의존성 없음.
//
// 중계(relay): 사내망처럼 api.telegram.org 가 막힌 PC 에서는 ssh 로 접속되는 서버에 넘겨 그 서버가 대신 호출한다.
//   - 호출마다 먼저 TLS 연결을 짧게 시도(PROBE_MS)하고, 안 되면 바로 중계로 보낸다. 결과는 1분 캐시.
//   - 서버에서 도는 코드는 python3 표준 라이브러리만 쓴다. 토큰은 명령줄(ps 에 보임)이 아니라 stdin 으로 넘긴다.
//   - 수신은 서버에서 getUpdates 를 계속 도는 ssh 프로세스 1개가 업데이트를 JSON 한 줄씩 흘려보낸다.
//     ssh 가 끊기면 원격 쪽 stdin 이 닫혀 원격 파이썬도 바로 끝난다(남은 폴러가 메시지를 먹지 않게).
// 오류 메시지에 토큰(주소에 들어감)이 섞이지 않게 한다 — bridge.log 에 남기 때문.
const tls = require('tls');
const { spawn } = require('child_process');

const API = 'https://api.telegram.org';
const HOST = 'api.telegram.org';
const PROBE_MS = 1500;
const DIRECT_TIMEOUT_MS = 15000;
const POLL_TIMEOUT_S = 25;
const RELAY_CONNECT_S = 8;
const MAX_DOWNLOAD = 20 * 1024 * 1024; // Bot API getFile 한도
const MAX_UPLOAD = 50 * 1024 * 1024;   // Bot API sendDocument 한도

// 서버에서 실행할 중계 코드. 첫 줄(JSON)로 요청을 받는다.
//   k=call: Bot API 메서드 호출 / k=dl: 파일 내려받기(base64) / k=up: sendDocument(multipart) / k=poll: getUpdates 를 계속 돌며 한 줄씩 출력
const RELAY_PY = String.raw`
import sys,json,base64,uuid,time,threading,os,urllib.request,urllib.error
r=json.loads(sys.stdin.buffer.readline().decode('utf-8'))
A='https://api.telegram.org/'
def call(m,b,t=15):
  q=urllib.request.Request(A+'bot'+r['t']+'/'+m,data=json.dumps(b).encode('utf-8'),headers={'Content-Type':'application/json'})
  try: return urllib.request.urlopen(q,timeout=t).read()
  except urllib.error.HTTPError as e: return e.read()
def out(b):
  sys.stdout.buffer.write(b); sys.stdout.buffer.flush()
k=r.get('k','call')
if k=='poll':
  def watch():
    sys.stdin.buffer.read()
    os._exit(0)
  threading.Thread(target=watch,daemon=True).start()
  off=r.get('o',0)
  while True:
    try:
      x=json.loads(call('getUpdates',{'offset':off,'timeout':25,'allowed_updates':['message']},40))
    except Exception as e:
      out((json.dumps({'relay_error':type(e).__name__})+'\n').encode()); time.sleep(5); continue
    if not x.get('ok'):
      out((json.dumps({'relay_error':str(x.get('error_code',''))+' '+str(x.get('description',''))})+'\n').encode()); time.sleep(5); continue
    for u in x['result']:
      off=u['update_id']+1
      out((json.dumps(u)+'\n').encode())
try:
  if k=='call':
    o=call(r['m'],r.get('b',{}),r.get('to',15))
  elif k=='dl':
    d=urllib.request.urlopen(A+'file/bot'+r['t']+'/'+r['p'],timeout=120).read()
    o=json.dumps({'ok':True,'result':base64.b64encode(d).decode()}).encode()
  elif k=='up':
    bd=uuid.uuid4().hex
    ps=[('--%s\r\nContent-Disposition: form-data; name="%s"\r\n\r\n%s\r\n'%(bd,n,v)).encode('utf-8') for n,v in r['f'].items()]
    ps.append(('--%s\r\nContent-Disposition: form-data; name="document"; filename="%s"\r\nContent-Type: application/octet-stream\r\n\r\n'%(bd,r['n'])).encode('utf-8')+base64.b64decode(r['d'])+b'\r\n')
    ps.append(('--%s--\r\n'%bd).encode())
    q=urllib.request.Request(A+'bot'+r['t']+'/'+r['m'],data=b''.join(ps),headers={'Content-Type':'multipart/form-data; boundary='+bd})
    try: o=urllib.request.urlopen(q,timeout=300).read()
    except urllib.error.HTTPError as e: o=e.read()
  else:
    o=json.dumps({'ok':False,'description':'unknown kind'}).encode()
except Exception as e:
  o=json.dumps({'ok':False,'description':'relay '+type(e).__name__}).encode()
out(o)
`;
const RELAY_COMMAND = `python3 -c "import base64;exec(base64.b64decode('${Buffer.from(RELAY_PY).toString('base64')}'))"`;

// api.telegram.org:443 에 ms 안에 TLS 연결까지 되면 true (회사망은 TCP 는 받아 주고 TLS 단계에서 막았다)
function probe(ms = PROBE_MS) {
  return new Promise((resolve) => {
    const s = tls.connect({ host: HOST, port: 443, servername: HOST });
    const timer = setTimeout(() => done(false), ms);
    function done(ok) { clearTimeout(timer); s.destroy(); resolve(ok); }
    s.once('secureConnect', () => done(true));
    s.once('error', () => done(false));
  });
}

function sshArgs(relay) {
  return ['-i', relay.key, '-o', 'BatchMode=yes', '-o', `ConnectTimeout=${RELAY_CONNECT_S}`, '-o', 'ServerAliveInterval=30',
    '-o', 'StrictHostKeyChecking=accept-new', relay.host, RELAY_COMMAND];
}

// 중계 1회 호출 — 응답 JSON 을 돌려준다
function relayOnce(relay, req, timeoutMs) {
  return new Promise((resolve, reject) => {
    let child;
    try { child = spawn(relay.ssh || 'ssh', sshArgs(relay), { windowsHide: true }); } catch (e) { return reject(new Error(`중계 실행 실패: ${e.code || e.message}`)); }
    const out = []; const err = [];
    let settled = false;
    const finish = (fn, v) => { if (!settled) { settled = true; clearTimeout(timer); fn(v); } };
    const timer = setTimeout(() => { child.kill(); finish(reject, new Error('중계 시간 초과')); }, timeoutMs);
    child.stdout.on('data', (d) => out.push(Buffer.from(d)));
    child.stderr.on('data', (d) => err.push(Buffer.from(d)));
    child.on('error', (e) => finish(reject, new Error(`중계 실행 실패: ${e.code || e.message}`)));
    child.on('close', (code) => {
      try { finish(resolve, JSON.parse(Buffer.concat(out).toString('utf8'))); } catch (_) {
        const last = Buffer.concat(err).toString('utf8').trim().split(/\r?\n/).pop() || '';
        finish(reject, new Error(`중계 실패: ssh 종료코드 ${code} ${last}`.trim()));
      }
    });
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify(req) + '\n');
  });
}

function apiResult(method, json) {
  if (!json || !json.ok) {
    const e = new Error(`Telegram ${method} 실패: ${json ? `${json.error_code || ''} ${json.description || ''}`.trim() : '응답 없음'}`);
    e.tgCode = json && json.error_code;
    throw e;
  }
  return json.result;
}

// cfg: { botToken, relay?: { host, key, ssh? } }
function createClient(cfg, log = () => {}) {
  const token = cfg.botToken;
  const relay = cfg.relay || null;
  let directOk = null; let checkedAt = 0;

  async function useRelay() {
    if (!relay) return false;
    if (directOk === null || Date.now() - checkedAt > 60000) { directOk = await probe(); checkedAt = Date.now(); }
    return !directOk;
  }

  async function direct(method, init, timeoutMs = DIRECT_TIMEOUT_MS) {
    let res;
    try {
      res = await fetch(`${API}/bot${token}/${method}`, { method: 'POST', ...init, signal: AbortSignal.timeout(timeoutMs) });
    } catch (e) {
      const err = new Error(`Telegram ${method} 연결 실패: ${(e.cause && e.cause.code) || e.name || 'unknown'}`);
      err.connectFailure = true;
      throw err;
    }
    return res.json().catch(() => ({ ok: false, error_code: res.status, description: 'JSON 아님' }));
  }

  // 직접 → (막혔거나 연결 실패면) 중계
  async function route(method, directFn, relayReq, relayTimeout) {
    if (await useRelay()) return relayOnce(relay, { t: token, ...relayReq }, relayTimeout);
    try { return await directFn(); } catch (e) {
      if (relay && e.connectFailure) { directOk = false; checkedAt = Date.now(); return relayOnce(relay, { t: token, ...relayReq }, relayTimeout); }
      throw e;
    }
  }

  async function call(method, body = {}, timeoutMs = DIRECT_TIMEOUT_MS) {
    const json = await route(method,
      () => direct(method, { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }, timeoutMs),
      { k: 'call', m: method, b: body, to: Math.ceil(timeoutMs / 1000) }, timeoutMs + 20000);
    return apiResult(method, json);
  }

  // file_id → Buffer (20MB 한도)
  async function download(fileId) {
    const f = await call('getFile', { file_id: fileId });
    if (f.file_size && f.file_size > MAX_DOWNLOAD) throw new Error(`파일이 너무 큽니다(${Math.round(f.file_size / 1048576)}MB) — 텔레그램 봇은 20MB 까지만 받을 수 있습니다`);
    if (await useRelay()) return Buffer.from(apiResult('download', await relayOnce(relay, { t: token, k: 'dl', p: f.file_path }, 180000)), 'base64');
    let res;
    try { res = await fetch(`${API}/file/bot${token}/${f.file_path}`, { signal: AbortSignal.timeout(120000) }); } catch (e) {
      if (!relay) throw new Error(`파일 다운로드 연결 실패: ${(e.cause && e.cause.code) || e.name}`);
      return Buffer.from(apiResult('download', await relayOnce(relay, { t: token, k: 'dl', p: f.file_path }, 180000)), 'base64');
    }
    if (!res.ok) throw new Error(`파일 다운로드 실패(HTTP ${res.status})`);
    return Buffer.from(await res.arrayBuffer());
  }

  // sendDocument — fields 는 문자열 값만(객체는 JSON 문자열로)
  async function sendDocument(fields, name, buf) {
    if (buf.length > MAX_UPLOAD) throw new Error(`파일이 너무 큽니다(${Math.round(buf.length / 1048576)}MB) — 텔레그램 봇은 50MB 까지만 보낼 수 있습니다`);
    const safeName = name.replace(/["\r\n\\]/g, '_');
    const json = await route('sendDocument', () => {
      const form = new FormData();
      for (const [k, v] of Object.entries(fields)) form.append(k, String(v));
      form.append('document', new Blob([buf]), safeName);
      return direct('sendDocument', { body: form }, 300000);
    }, { k: 'up', m: 'sendDocument', f: Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, String(v)])), n: safeName, d: buf.toString('base64') }, 400000);
    return apiResult('sendDocument', json);
  }

  // 메시지 수신 — onUpdate(update) 를 순서대로 부른다. stop() 을 돌려준다.
  function startPolling(getOffset, onUpdate) {
    let stopped = false; let child = null;
    const handle = async (u) => { try { await onUpdate(u); } catch (e) { log('텔레그램 처리 오류', e.stack || e.message); } };

    async function directLoop() {
      while (!stopped) {
        if (await useRelay()) return relayLoop();
        try {
          const ups = await call('getUpdates', { offset: getOffset(), timeout: POLL_TIMEOUT_S, allowed_updates: ['message'] }, (POLL_TIMEOUT_S + 15) * 1000);
          for (const u of ups) await handle(u);
        } catch (e) {
          log('텔레그램 수신 오류', e.message, '— 5초 후 재시도');
          await new Promise((r) => setTimeout(r, 5000));
        }
      }
    }

    function relayLoop() {
      if (stopped) return;
      log('텔레그램 수신 시작(중계', relay.host + ')');
      try { child = spawn(relay.ssh || 'ssh', sshArgs(relay), { windowsHide: true }); } catch (e) {
        log('중계 실행 실패', e.message, '— 30초 후 재시도'); setTimeout(restart, 30000); return;
      }
      let buf = ''; let chain = Promise.resolve();
      child.stdout.on('data', (d) => {
        buf += d.toString('utf8');
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
          if (!line) continue;
          let u; try { u = JSON.parse(line); } catch (_) { continue; }
          if (u.relay_error) { log('텔레그램 중계 수신 오류', u.relay_error); continue; }
          chain = chain.then(() => handle(u));
        }
      });
      let errTail = '';
      child.stderr.on('data', (d) => { errTail = (errTail + d.toString('utf8')).slice(-500); });
      child.on('error', (e) => log('중계 프로세스 오류', e.message));
      child.on('close', (code) => {
        child = null;
        if (stopped) return;
        log('텔레그램 중계 수신 끊김', `code=${code}`, errTail.trim().split(/\r?\n/).pop() || '', '— 10초 후 재연결');
        setTimeout(restart, 10000);
      });
      child.stdin.on('error', () => {});
      child.stdin.write(JSON.stringify({ t: token, k: 'poll', o: getOffset() }) + '\n'); // stdin 은 열어 둔다 — 닫히면 원격 폴러가 끝난다
    }

    function restart() {
      if (stopped) return;
      directOk = null; // 망이 바뀌었을 수 있어 직접 연결부터 다시 본다
      directLoop();
    }
    directLoop();
    return () => { stopped = true; if (child) child.kill(); };
  }

  return { call, download, sendDocument, startPolling, relay };
}

module.exports = { createClient, probe, MAX_DOWNLOAD, MAX_UPLOAD };
