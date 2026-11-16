# create-cms — 신규 CMS 프로젝트 씨앗

이 저장소에는 **새 CMS 프로젝트를 만드는 스킬 하나만** 들어 있습니다. clone 한 폴더에서 Claude Code 로
`/00.프로젝트관리:초기프로젝트생성`을 실행하면 개발 템플릿 [claude-cms](https://github.com/kimmj6079/claude-cms)에서
하네스(에이전트·스킬·hook)와 공통 폴더, 그리고 고른 런타임 조합의 소스만 받아 와 이 폴더를 새 프로젝트로 바꿉니다.

> 이 저장소는 claude-cms 의 `node .claude/scripts/publish_seed.js`가 만듭니다. 여기서 직접 고치지 말고 claude-cms 쪽
> `.claude/commands/00.프로젝트관리/`를 고친 뒤 다시 만드세요.

## 1. 사전 준비

| 도구 | 필요 여부 |
|---|---|
| **Git** | 필수 — 없으면 스킬이 바로 멈춥니다 |
| [Claude Code](https://claude.com/claude-code) | 필수 |
| JDK 21 · Maven · Node.js/npm · Python | 조합에 따라 필요(없으면 스킬이 경고만 하고 계속 진행) — 표는 생성 후 `guide/INSTALL.md` 1절 |
| DB | 접속정보(호스트·포트·DB명·계정)를 미리 준비 |
| 새 프로젝트용 저장소 | Git: 스킬이 GitHub 에 새로 만들거나(아래 `gh` 필요) 미리 만든 **빈** 저장소 URL 을 받아 초기 커밋을 push 까지 합니다 / SVN: 빈 저장소 URL(commit 은 직접) |
| [GitHub CLI(`gh`)](https://cli.github.com) | 선택 — `gh auth login`까지 해 두면 GitHub 저장소를 자동으로 만듭니다. GitHub SSH 키가 등록돼 있으면 origin 을 SSH 주소로 겁니다. 없거나 GitHub API 가 막힌 망(사내망 등)이면 URL 입력으로 진행 |

함께 쓰는 Claude Code 플러그인(터미널에서 — 설치 후 새 세션부터 적용):

```powershell
claude plugin install superpowers@claude-plugins-official
claude plugin marketplace add forrestchang/andrej-karpathy-skills
claude plugin install andrej-karpathy-skills@karpathy-skills
claude plugin marketplace add revfactory/harness
claude plugin install harness@harness-marketplace
claude plugin marketplace add Egonex-AI/Understand-Anything
claude plugin install understand-anything
```

Notion 프로젝트까지 만들려면 PC 홈 `~/.cms-notion/notion-config.json`에
`{ "token": "ntn_...", "parentPageId": "32자리페이지ID" }`를 넣어 둡니다(발급 방법은
`.claude/commands/00.프로젝트관리/notion-프로젝트생성.md` "사전 준비"). 없으면 Notion 단계만 건너뜁니다.

## 2. 새 프로젝트 만들기

```powershell
# {새 프로젝트 폴더} 는 프로젝트마다 정한다(예: D:\safety-cms). 아직 없는 폴더여야 한다
git clone https://github.com/kimmj6079/create-cms.git {새 프로젝트 폴더}
```

그 폴더에서 Claude Code 를 열고 실행합니다(스킬은 실행한 폴더를 새 프로젝트로 만든다 — 경로는 어디든 된다).

```
/00.프로젝트관리:초기프로젝트생성 프로젝트명
```

스킬이 런타임 조합(①SSR Boot ②SSR 전자정부 ③분리형+React ④분리형+Vue ⑤Python+React ⑥Python+Vue ⑦SSR Thymeleaf), 영문약어,
DB 접속정보, 형상관리(GitHub 새로 만들기 또는 URL)를 차례로 묻습니다. 이 폴더의 `.git`(create-cms 이력)은 스킬이 지우고 새 저장소로 다시 연결합니다.

**끝나면 Claude Code 를 재시작하세요.** 이 세션은 씨앗 상태로 떴기 때문에, 받아 온 hook·에이전트·Playwright MCP 는
새 세션부터 동작합니다. 그다음 할 일(DB 반영·빌드·`/cms-파이프라인`)은 생성된 `guide/INSTALL.md` 5절에 있습니다.
