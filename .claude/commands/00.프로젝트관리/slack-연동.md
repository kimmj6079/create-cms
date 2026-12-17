---
name: 00.프로젝트관리:slack-연동
description: 개발PM Slack 연동 — 공용 워크스페이스의 "개발PM" 앱으로 프로젝트 비공개 채널 #prj-{약어}-{프로젝트명}을 만들고, 이 PC의 Slack 브리지(채널 → 프로젝트 폴더 매핑)에 등록해 Slack에서 개발PM에게 업무를 지시하고 보고를 받게 한다. 초기프로젝트생성이 선택 단계로 호출하며, 그때 못 했으면 나중에 단독으로 실행한다("슬랙 연동해줘", "슬랙 채널 만들어줘", "브리지 설정"). PC 최초 1회는 Slack 앱 생성·토큰 입력 안내까지 한다.
---

# 개발PM Slack 연동

```
Slack #prj-{약어}-{프로젝트명} ──(Socket Mode, PC → Slack 연결만)──▶ PC 브리지 ──▶ claude -p --agent 00.개발PM-에이전트
        스레드 답글 ◀─────────────────────────────────────────────── 결과·질문·완료 보고   (프로젝트 폴더에서 실행)
```

- **브리지**: PC에 상주하는 Node 프로그램 1개(`scripts/slack/bridge.js`). 포트를 열지 않는다. 이 PC의 여러 프로젝트를 채널ID로 구분해 담당하고, PC 전체에서 한 번에 업무 1건만 실행한다(8080·Tomcat 공유). 텔레그램 연동(`00.프로젝트관리:telegram-연동`)도 **같은 브리지·같은 큐**를 쓴다.
- **연결 단위**: 프로젝트 폴더 1개 = 메신저 연결 1개. Slack 채널을 연결하면 같은 폴더의 텔레그램 연결은 해제된다 — 단독 실행인데 텔레그램이 연결된 폴더면(`telegram_setup.js check`의 `projects`에서 같은 경로) 3단계 전에 "텔레그램 연결을 해제하고 Slack으로 바꿀까요?"를 확인받는다.
- **설정 위치**: 저장소가 아니라 PC 홈 `~/.cms-pm-bridge/`(`config.json` 토큰·허용 사용자·채널 매핑, `state.json` 스레드↔세션). 토큰을 커밋하지 않기 위해서이며, 프로젝트 저장소에는 Slack 정보를 아무것도 남기지 않는다.
- **Slack에서 하는 일**: 새 메시지 = 새 업무, 스레드 답장 = 같은 세션 이어서(게이트 답변 포함), `상태` = 진행대장 요약, `중단` = 실행 중지.
- **파일 주고받기**: 메시지에 파일(`.pptx` 등)을 첨부하면 브리지가 프로젝트 `doc/00.관리/008.PM/slack/{스레드ts}/받은파일/`에 내려받아 경로를 PM에게 넘긴다. 작업이 끝나면 PM이 같은 폴더 `보낼파일.txt`에 적은 결과 파일(프로젝트 폴더 안만)을 브리지가 같은 스레드에 올린다 — Slack에서 바로 내려받는다. 앱 권한 `files:read`·`files:write`가 필요하다.
- **Slack에서의 확인 작업(2026-11-25)**: `-p` 실행이라 hook 의 `ask` 는 사람에게 묻지 못하고 거부된다(2026-10-16 실측 — `PermissionRequest` hook 도 불리지 않음, 2026-11-25 실측). 그래서 브리지가 `CMS_PM_BRIDGE=1` 로 띄우고 hook 이 직접 처리한다 — **DB 쓰기**는 스레드에 "🔐 승인 필요"(사유·비밀번호를 가린 명령)를 올리고 허용 목록 사용자가 그 스레드(또는 같은 채널)에 `승인` 또는 `거절 [이유]`로 답하면 그대로 진행·중단한다(25분 무응답이면 거절, `CMS_PM_APPROVAL_WAIT_MIN` 으로 조정, 프로젝트의 hook 이 2026-11-25 이후판이어야 한다 — `.claude/hooks/check_db_write_gate.js`·`lib/`). **운영 배포·되돌릴 수 없는 git** 은 묻지 않고 거부한다 — PC 터미널 `개발PM`에서만(사용자 결정). 거부된 작업은 브리지가 스레드에 알린다.

## 입력

`$ARGUMENTS`

- `{프로젝트명}|{영문약어}` — 초기프로젝트생성 5-1단계가 넘기는 형식. 그대로 쓴다.
- 비어 있으면(단독 실행) 프로젝트명·약어를 한 번에 묻는다. `globals.properties`·`project-runtime.json`·Notion 등에서 이미 알 수 있으면 제안값으로 보여 준다.
- 프로젝트 폴더는 **현재 작업 디렉토리**(저장소 루트)다.

스크립트 경로(아래 `$S`)는 저장소 루트 기준 `.claude/commands/00.프로젝트관리/scripts/slack`이다.

## 1단계 — PC 설정 확인

```bash
node ".claude/commands/00.프로젝트관리/scripts/slack/slack_setup.js" check
```

`ready: true`면 3단계로 간다. 아니면 2단계 — 단 저장소에 `doc/07.운영/073.Slack/slack-tokens.json`(토큰 보관 파일, 골격에는 안 들어감)이 있으면 앱을 새로 만들지 않고 `node "$S/slack_setup.js" config --from "doc/07.운영/073.Slack/slack-tokens.json"`으로 저장한 뒤 다시 확인한다.

## 2단계 — PC 최초 1회: Slack 앱 생성 + 토큰 저장

사람이 해야 하는 일이라 아래 안내를 그대로 보여 주고, 값을 받는다(일반 질문 — 토큰은 자유 텍스트).

1. https://api.slack.com/apps → **Create New App → From a manifest** → 공용 워크스페이스 선택 → `$S/slack-app-manifest.json` 내용을 붙여 넣기 → Create
   (비공개 채널 생성·읽기·쓰기, 파일 받기·올리기(`files:read`·`files:write`) 권한과 Socket Mode가 미리 들어 있다)
   - **이미 만든 앱**(2026-10-29 이전 매니페스트)은 **OAuth & Permissions → Bot Token Scopes**에 `files:read`·`files:write`를 추가하고 **Reinstall to Workspace** 한다. 봇 토큰은 그대로라 `config`를 다시 할 필요 없고, 4단계 `install`로 브리지를 갱신한 뒤 브리지를 재시작한다. 권한이 없으면 첨부 메시지에 브리지가 이 안내를 답한다.
2. **Basic Information → App-Level Tokens → Generate** — scope `connections:write` → `xapp-…` 토큰 복사
3. **Install App → Install to Workspace** → `xoxb-…` Bot User OAuth Token 복사 (워크스페이스 관리자 승인이 필요한 조직이면 승인 후)
4. 명령을 허용할 사람의 **Slack 멤버 ID**(프로필 → ⋮ → 멤버 ID 복사, `U…`) — 여러 명이면 쉼표

받은 값으로 저장한다(토큰은 화면·보고에 다시 출력하지 않는다):

```bash
node ".claude/commands/00.프로젝트관리/scripts/slack/slack_setup.js" config --app-token "xapp-…" --bot-token "xoxb-…" --users "U…,U…"
```

`auth.test` 실패(`invalid_auth` 등)면 토큰을 다시 받는다. 사내망에서 `fetch failed`면 Slack 차단 가능성이 있다 — 중단하고 "Slack 연동 보류(네트워크)"로 보고한다.

## 3단계 — 채널 생성 + 매핑 등록

```bash
node ".claude/commands/00.프로젝트관리/scripts/slack/slack_setup.js" channel --abbr "{약어}" --name "{프로젝트명}" --path "."
```

- 이름은 `prj-{약어}-{프로젝트명}`(소문자, 공백·기호는 `-`, 80자 이하)을 **비공개 채널**로 만든다. Slack이 이름을 거부하면(`invalid_name*` — 공식 API 문서상 영문 소문자·숫자·`-`·`_`만 보장) `prj-{약어}`로 만들고 프로젝트명은 채널 설명에 들어간다. 결과의 `notes`를 그대로 보고한다.
- 같은 이름이 이미 있고 봇이 멤버면 재사용한다(다시 실행해도 안전). 같은 폴더의 이전 매핑은 새 채널로 바뀐다.
- 매핑에는 실행한 폴더의 **절대경로**가 저장된다. 프로젝트 폴더를 옮기거나 이름을 바꾸면 새 위치에서 이 단계를 다시 실행한다(같은 채널을 재사용하고 경로만 갱신).
- 허용 사용자를 채널에 초대한다. 브리지는 이름이 아니라 **채널ID**로 프로젝트를 찾으므로, 나중에 Slack에서 채널 이름을 바꿔도 연동은 유지된다.

## 4단계 — 브리지 설치·실행

```bash
node ".claude/commands/00.프로젝트관리/scripts/slack/slack_setup.js" install
```

브리지 파일(`bridge.js`·`lib.js`·`telegram.js`)을 `~/.cms-pm-bridge/`로 복사한다(템플릿이 갱신되면 다시 실행해 덮어쓴다). 실행 중인 브리지가 이미 있으면 새 채널은 다음 메시지부터 자동 인식되지만, 파일이 바뀌었거나 Slack을 처음 켜는 거면(텔레그램만 켜져 있던 브리지) 재시작해야 한다 — 브리지는 시작할 때 켤 메신저를 정한다. 브리지가 없으면 사람에게 아래 명령을 안내한다 — **이 세션에서 띄우지 않는다**(세션 종료와 함께 죽거나 셸이 묶인다):

```powershell
# 창 없이 실행 (로그: ~/.cms-pm-bridge/bridge.log)
Start-Process node -ArgumentList "`"$env:USERPROFILE\.cms-pm-bridge\bridge.js`"" -WindowStyle Hidden
# 로그인 시 자동 실행(선택)
Register-ScheduledTask -TaskName "개발PM-메신저브리지" -Trigger (New-ScheduledTaskTrigger -AtLogOn) -Action (New-ScheduledTaskAction -Execute (Get-Command node).Source -Argument "`"$env:USERPROFILE\.cms-pm-bridge\bridge.js`"")
```

- 브리지는 이 PC 안에서 잠금 파일로 1개만 뜬다. **다른 PC·사내 개발서버에서 같은 앱으로 브리지를 띄우면 메시지가 무작위로 나뉜다** — 옮길 때는 이쪽 브리지를 끄고(`Stop-Process`, 예약 작업 해제) 새 머신에서 1~4단계를 다시 한다(매핑 경로가 바뀐다).
- 업무 1건 최대 실행 시간은 기본 6시간(`CMS_PM_MAX_RUN_MIN`).

## 5단계 — 결과 보고

- 워크스페이스, 채널 `#{실제 이름}`(ID), 연결된 프로젝트 폴더, 허용 사용자 수, `notes`
- 브리지 상태(실행 중 / 실행 명령 안내)
- 사용법 한 줄: "채널에 업무 지시(파일 첨부 가능, 결과 파일은 스레드에 올라옴) → 개발PM이 스레드로 질문·보고 / 답은 스레드 답장 / `상태` / `중단`. 실배포와 로컬 외 DB 반영은 Slack에서 실행되지 않으며 PC 터미널 `개발PM`으로 이어서 한다(로컬 개발 DB는 CLAUDE.md '로컬 DB 자동 반영과 백업' 조건이면 백업 후 자동 반영)."

실패해도 프로젝트 생성 흐름을 막지 않는다 — 초기프로젝트생성에서 호출됐으면 실패 사유와 "나중에 `/slack-연동`으로 다시 실행"을 반환한다.
