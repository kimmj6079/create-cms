#!/usr/bin/env node
// seed_doc_filter.js — 새 프로젝트로 복사할 doc/ 를 허용 목록(seed-doc-allowlist.txt)으로 거른다.
//
//   node seed_doc_filter.js --combo boot                 미리보기(이 저장소 기준 — 남는 것·빠지는 것 개수, 맞는 파일 없는 규칙 경고)
//   node seed_doc_filter.js --combo boot --list          남는 파일 목록까지 출력
//   node seed_doc_filter.js --root <폴더> --combo boot --apply
//                                                        <폴더>/doc 에서 목록에 없는 파일을 지운다(초기프로젝트생성 2단계가 staging 에 실행)
//
// 규칙 형식은 seed-doc-allowlist.txt 머리말. doc/ 바로 아래 폴더와 `폴더만:` 폴더는 비어도 .gitkeep 으로 남긴다.
// 허용 목록은 이 스크립트 옆 파일을 읽는다 — 생성 스킬은 받아온 골격(staging) 안의 이 스크립트를 실행하므로
// 목록을 고치면 claude-cms push 만으로 반영된다(씨앗 저장소 재배포 불필요).
'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const COMBOS = ['boot', 'cms', 'thymeleaf', 'split-react', 'split-vue', 'split-python-react', 'split-python-vue'];
const LIST_FILE = path.join(__dirname, 'seed-doc-allowlist.txt');

const args = process.argv.slice(2);
const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const root = path.resolve(opt('--root') || process.cwd());
const combo = opt('--combo');
const apply = args.includes('--apply');
const showList = args.includes('--list');
if (!COMBOS.includes(combo)) { console.error(`--combo 는 ${COMBOS.join('|')} 중 하나여야 합니다 (받은 값: ${combo})`); process.exit(1); }

const docDir = path.join(root, 'doc');
if (!fs.existsSync(docDir)) { console.error(`doc 폴더가 없습니다: ${docDir}`); process.exit(1); }

// ── 허용 목록 읽기 ──
const toRe = (pat, dir) => new RegExp('^' + pat.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*') + (dir ? '' : '$'));
const fileRules = [];
const dirOnly = [];
for (const raw of fs.readFileSync(LIST_FILE, 'utf8').split(/\r?\n/)) {
  const line = raw.trim();
  if (!line || line.startsWith('#')) continue;
  const m = /^\[([^\]]+)\]\s+(.*)$/.exec(line);
  const combos = m ? m[1].split(',').map((s) => s.trim()) : null;
  if (combos && !combos.includes(combo)) continue;
  const body = m ? m[2] : line;
  const d = /^폴더만:\s*(.+)$/.exec(body);
  if (d) { dirOnly.push(d[1].replace(/\/+$/, '')); continue; }
  fileRules.push({ pat: body, re: toRe(body, body.endsWith('/')), hit: 0 });
}

// ── doc 아래 파일 수집(doc 기준 상대경로, / 구분) ──
// 미리보기는 git 이 아는 파일(커밋됨 + 무시되지 않는 새 파일)만 센다 — 골격은 git 에서 받으므로 .gitignore 된 로컬 파일은 가지 않는다.
// 적용 대상(staging)은 .git 이 없는 폴더라 파일시스템을 그대로 훑는다.
let files = null;
if (!apply) {
  try {
    files = execFileSync('git', ['-c', 'core.quotepath=off', '-C', root, 'ls-files', '-co', '--exclude-standard', '--', 'doc'], { encoding: 'utf8' })
      .split('\n').filter(Boolean).map((f) => f.replace(/^doc\//, '')).filter((f) => fs.existsSync(path.join(docDir, f)));
  } catch { files = null; }
}
if (!files) {
  files = [];
  const walk = (abs, rel) => {
    for (const e of fs.readdirSync(abs, { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(path.join(abs, e.name), r);
      else files.push(r);
    }
  };
  walk(docDir, '');
}
const topDirs = fs.readdirSync(docDir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
const keepDirs = [...new Set([...topDirs, ...dirOnly])];

// ── 판정 ──
const keep = [];
const remove = [];
for (const f of files) {
  const parent = f.includes('/') ? f.slice(0, f.lastIndexOf('/')) : '';
  let ok = path.posix.basename(f) === '.gitkeep' && keepDirs.includes(parent);
  for (const r of fileRules) if (r.re.test(f)) { r.hit++; ok = true; }
  (ok ? keep : remove).push(f);
}
const missingDirOnly = dirOnly.filter((d) => !fs.existsSync(path.join(docDir, d)));
const size = (list) => list.reduce((s, f) => s + fs.statSync(path.join(docDir, f)).size, 0);
const mb = (n) => `${(n / 1048576).toFixed(1)}MB`;

console.log(`[seed-doc] 조합=${combo}  남김 ${keep.length}개(${mb(size(keep))})  제외 ${remove.length}개(${mb(size(remove))})  ${apply ? '— 적용' : '— 미리보기'}`);
const stale = fileRules.filter((r) => !r.hit).map((r) => r.pat);
if (stale.length) console.log(`[seed-doc][경고] 맞는 파일이 없는 규칙(파일 이름이 바뀌었는지 확인): ${stale.join(' | ')}`);
if (missingDirOnly.length) console.log(`[seed-doc] 폴더만 규칙 — 없어서 새로 만들 폴더: ${missingDirOnly.join(', ')}`);

const hasKeptFile = (d) => keep.some((f) => f.startsWith(`${d}/`) && path.posix.basename(f) !== '.gitkeep');
const emptyKeepDirs = keepDirs.filter((d) => !hasKeptFile(d));
if (showList) {
  for (const f of keep) console.log(`  ${f}`);
  for (const d of emptyKeepDirs) console.log(`  ${d}/  (빈 폴더 — .gitkeep)`);
}

if (!apply) process.exit(0);

// ── 적용: 제외 파일 삭제 → 빈 폴더 정리 → 남길 폴더 .gitkeep ──
for (const f of remove) fs.rmSync(path.join(docDir, f), { force: true });
const pruneEmpty = (abs, rel) => {
  for (const e of fs.readdirSync(abs, { withFileTypes: true })) {
    if (e.isDirectory()) pruneEmpty(path.join(abs, e.name), rel ? `${rel}/${e.name}` : e.name);
  }
  if (rel && !keepDirs.includes(rel) && fs.readdirSync(abs).length === 0) fs.rmdirSync(abs);
};
pruneEmpty(docDir, '');
for (const d of keepDirs) {
  const abs = path.join(docDir, d);
  fs.mkdirSync(abs, { recursive: true });
  if (fs.readdirSync(abs).length === 0) fs.writeFileSync(path.join(abs, '.gitkeep'), '');
}
console.log(`[seed-doc] 완료 — 빈 채로 남긴 폴더 ${emptyKeepDirs.length}개: ${emptyKeepDirs.join(', ') || '없음'}`);
