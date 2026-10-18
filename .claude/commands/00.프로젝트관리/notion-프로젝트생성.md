---
name: 00.프로젝트관리:notion-프로젝트생성
description: 신규 프로젝트 시작 시 노션 상위 페이지 하위에 프로젝트명 서브페이지(폴더)를 만들고, 그 안에 요구사항/태스크 DB + 표준 SI 산출물 폴더 트리(00.관리~99.기타)를 생성 + 프로젝트 인덱스에 등록
---

# 노션 프로젝트관리 구조 생성

아래 지시를 확인 없이 즉시 실행한다.

## 구조

```
정부SI관리 (parentPageId, 최초 1회 준비)
 ├─ 프로젝트 (인덱스 DB, 최초 1회 생성 후 재사용) — 전체 프로젝트 목록 + 상태 + 폴더링크
 ├─ [프로젝트명 A] (서브페이지 = 폴더)
 │    ├─ 요구사항 (이 프로젝트 전용 DB)
 │    ├─ 태스크   (이 프로젝트 전용 DB, 요구사항과 relation)
 │    ├─ 00.관리      ├ 001.제안요청서 ├ 002.기술협상서 ├ 003.계약서 ├ 004.WBS ├ 050.기타
 │    ├─ 10.분석      ├ 101.요구사항  ├ 102.관련자료   ├ 150.기타
 │    ├─ 20.설계      ├ 201.도메인정의서 ├ 202.용어정의서 ├ 203.ERD ├ 204.화면설계서
 │    │                ├ 205.메뉴구조도  ├ 206.DB스키마정보 ├ 207.프로그램목록
 │    │                ├ 208.테이블명세서 ├ 209.클래스다이어그램 ├ 250.기타
 │    ├─ 30.구현      ├ 301.모듈 ├ 302.인터페이스 ├ 303.표준코드 ├ 304.이관 ├ 305.연계 ├ 306.기타
 │    ├─ 40.테스트    ├ 401.단위테스트 ├ 402.통합테스트
 │    ├─ 50.운영전환  ├ 501.운영정보 ├ 502.전환일정
 │    ├─ 60.안정화지원 ├ 601.오류내역 ├ 602.보완사항 ├ 603.추가개발
 │    └─ 99.기타      └ 991.기타
 ├─ [프로젝트명 B] (서브페이지 = 폴더, 동일 구조)
 └─ ...
```

프로젝트마다 별도 서브페이지(폴더) + 전용 요구사항/태스크 DB + **표준 SI 산출물 폴더 트리(00.관리~99.기타)**를 생성해 프로젝트 간 데이터가 섞이지 않는다.
전체 현황은 "프로젝트" 인덱스 DB 한 곳에서 파악하고, 각 행의 "폴더링크"로 해당 프로젝트 폴더로 이동한다.
표준 폴더 트리는 산출물 문서(제안요청서~오류내역 등)를 종류별로 정리해두는 용도이고, "요구사항"/"태스크" DB는 별도의 진행 관리용 트래커다 — 둘은 서로 대체 관계가 아니라 함께 존재한다.

## 사전 준비 (최초 1회, 사용자가 직접 수행)

1. https://www.notion.com/my-integrations 에서 "New integration" 생성 → Internal Integration Secret 복사
2. 노션 워크스페이스에 프로젝트관리용 상위 페이지 생성 (예: "정부SI관리")
3. 해당 페이지 우측 상단 `···` → Connections → 1번에서 만든 integration 연결
4. 페이지 URL에서 32자리 페이지 ID 추출
5. PC 홈 `~/.cms-notion/notion-config.json`(Windows `%USERPROFILE%\.cms-notion\`)에 아래처럼 token, parentPageId 입력

   ```json
   { "token": "ntn_...", "parentPageId": "32자리페이지ID" }
   ```

이 값이 비어있으면 아래 스크립트는 안내 메시지만 출력하고 종료한다.

**설정은 저장소가 아니라 PC 홈에 둔다** — 프로젝트 폴더 안에 두면 `초기프로젝트생성` 4단계의 `git add -A`에
토큰이 딸려 들어간다(`slack-연동`의 `~/.cms-pm-bridge/`와 같은 이유). 프로젝트 인덱스 DB ID·프로젝트 목록 캐시
(`notion-db-cache.json`)도 여러 프로젝트가 같이 쓰는 PC 단위 값이라 같은 폴더에 둔다. 예전 위치
(`.claude/commands/00.프로젝트관리/`)에 파일이 남아 있으면 처음 실행할 때 홈으로 복사해 이어 쓴다.

## 입력

프로젝트명 : $ARGUMENTS

예시: `공공기관 안전관리 시스템`

`$ARGUMENTS`에 `|`가 포함되어 있으면(`00.프로젝트관리:초기프로젝트생성`이 이미 영문약어를 받아
`{프로젝트명}|{영문약어}` 형식으로 넘긴 경우) `|` 앞부분을 프로젝트명, 뒷부분을 약어로 바로 쓰고
아래 질문을 **생략**한다.

`|`가 없으면(프로젝트명만 온 경우) 프로젝트명 외에 **프로젝트 약어**(영문, 향후 DB 스키마명·로컬
폴더명 등에 사용될 예정)를 `AskUserQuestion`으로 별도 질문해서 받는다.

- 질문: "이 프로젝트의 영문 약어를 입력하세요 (예: sample_cms — 향후 DB 스키마명/로컬 폴더명에 사용됩니다)."
- 자유 텍스트 답변을 그대로 약어로 사용한다.

## 실행 절차

`$ARGUMENTS`에 `|`가 없어 `AskUserQuestion`으로 약어를 물었다면, 그 답변을 아래 코드의
`{AskUserQuestion 답변}` 자리에 대입한 뒤 실행한다. `|`가 있었다면 질문 없이 코드가 알아서
`$rawArgs`를 파싱하므로 그대로 실행한다.

```powershell
$ErrorActionPreference = "Stop"
$rawArgs = "$ARGUMENTS".Trim()
if ($rawArgs -match '^(.+)\|(.+)$') {
    # 00.프로젝트관리:초기프로젝트생성이 이미 영문약어를 받아 "{프로젝트명}|{영문약어}" 형식으로 넘긴 경우
    $projectName = $matches[1].Trim()
    $projectAbbr = $matches[2].Trim()
} else {
    $projectName = $rawArgs
    if (-not $projectName) { $projectName = "새 프로젝트" }
    $projectAbbr = "{AskUserQuestion 답변}"
}
$client = ""
$domain = "기타"

$notionHome = Join-Path $env:USERPROFILE ".cms-notion"
$configPath = Join-Path $notionHome "notion-config.json"
$cachePath  = Join-Path $notionHome "notion-db-cache.json"
New-Item -ItemType Directory -Force $notionHome | Out-Null

# 예전 위치(프로젝트 폴더 안)에 남은 파일은 홈으로 옮겨 이어 쓴다 — 홈에 이미 있으면 홈 것이 우선
$legacyDir = ".\.claude\commands\00.프로젝트관리"
foreach ($f in @("notion-config.json", "notion-db-cache.json")) {
    $legacy = Join-Path $legacyDir $f
    if ((Test-Path $legacy) -and -not (Test-Path (Join-Path $notionHome $f))) {
        Copy-Item $legacy (Join-Path $notionHome $f)
        Write-Host "[안내] $legacy 를 $notionHome 로 복사했습니다. 프로젝트 폴더의 원본은 커밋되지 않게 지우세요."
    }
}

if (-not (Test-Path $configPath)) {
    Write-Host "$configPath 가 없습니다 — 이 스킬 파일 상단 '사전 준비' 5번대로 만드세요."
    exit 1
}
$config = Get-Content $configPath | ConvertFrom-Json
$token = $config.token
$parentPageId = $config.parentPageId

if (-not $token -or -not $parentPageId) {
    Write-Host "notion-config.json 에 token / parentPageId 를 먼저 입력하세요."
    Write-Host "발급 방법은 이 스킬 파일 상단 '사전 준비' 항목 참고."
    exit 1
}

$headers = @{
    Authorization     = "Bearer $token"
    "Notion-Version"  = "2022-06-28"
    "Content-Type"    = "application/json; charset=utf-8"
}

function New-NotionDatabase {
    param($title, $parentPageId, $properties)
    $body = @{
        parent     = @{ type = "page_id"; page_id = $parentPageId }
        title      = @(@{ type = "text"; text = @{ content = $title } })
        properties = $properties
    } | ConvertTo-Json -Depth 10
    $bodyBytes = [System.Text.Encoding]::UTF8.GetBytes($body)
    return Invoke-RestMethod -Uri "https://api.notion.com/v1/databases" -Method POST -Headers $headers -Body $bodyBytes
}

function New-NotionSubpage {
    param($title, $parentPageId)
    $body = @{
        parent     = @{ type = "page_id"; page_id = $parentPageId }
        properties = @{ title = @{ title = @(@{ text = @{ content = $title } }) } }
    } | ConvertTo-Json -Depth 10
    $bodyBytes = [System.Text.Encoding]::UTF8.GetBytes($body)
    return Invoke-RestMethod -Uri "https://api.notion.com/v1/pages" -Method POST -Headers $headers -Body $bodyBytes
}

function Add-NotionRelationProperty {
    param($databaseId, $propName, $targetDbId)
    $body = @{
        properties = @{
            $propName = @{ relation = @{ database_id = $targetDbId; single_property = @{} } }
        }
    } | ConvertTo-Json -Depth 10
    $bodyBytes = [System.Text.Encoding]::UTF8.GetBytes($body)
    Invoke-RestMethod -Uri "https://api.notion.com/v1/databases/$databaseId" -Method PATCH -Headers $headers -Body $bodyBytes | Out-Null
}

function Add-NotionRichTextPropertyIfMissing {
    param($databaseId, $propName)
    $body = @{ properties = @{ $propName = @{ rich_text = @{} } } } | ConvertTo-Json -Depth 10
    $bodyBytes = [System.Text.Encoding]::UTF8.GetBytes($body)
    Invoke-RestMethod -Uri "https://api.notion.com/v1/databases/$databaseId" -Method PATCH -Headers $headers -Body $bodyBytes | Out-Null
}

# 1) 프로젝트 인덱스 DB (최초 1회만 생성, 이후 재사용)
if (Test-Path $cachePath) {
    $cache = Get-Content $cachePath | ConvertFrom-Json
    $projectDbId = $cache.projectDbId
    Write-Host "기존 프로젝트 인덱스 DB를 재사용합니다."
    # 과거에 생성된 인덱스 DB에는 "프로젝트약어" 속성이 없을 수 있으므로 없으면 보강한다.
    Add-NotionRichTextPropertyIfMissing -databaseId $projectDbId -propName "프로젝트약어"
} else {
    Write-Host "프로젝트 인덱스 DB를 생성합니다..."
    $projectProps = @{
        "프로젝트명"   = @{ title = @{} }
        "프로젝트약어" = @{ rich_text = @{} }
        "고객사"       = @{ rich_text = @{} }
        "상태"         = @{ select = @{ options = @(
            @{ name = "제안"; color = "gray" },
            @{ name = "계약"; color = "blue" },
            @{ name = "진행"; color = "yellow" },
            @{ name = "완료"; color = "green" }
        ) } }
        "시작일"       = @{ date = @{} }
        "마감일"       = @{ date = @{} }
        "계약금액"     = @{ number = @{ format = "won" } }
        "도메인"       = @{ select = @{ options = @(
            @{ name = "공공"; color = "blue" },
            @{ name = "기업"; color = "purple" },
            @{ name = "기타"; color = "gray" }
        ) } }
        "폴더링크"     = @{ url = @{} }
    }
    $projectDb = New-NotionDatabase -title "프로젝트" -parentPageId $parentPageId -properties $projectProps
    $projectDbId = $projectDb.id
    @{ projectDbId = $projectDbId; projects = @() } | ConvertTo-Json | Out-File -FilePath $cachePath -Encoding utf8
    Write-Host "  - 프로젝트 인덱스 DB 생성 완료"
}

# 2) 프로젝트명 서브페이지(폴더) 생성
$subpage = New-NotionSubpage -title $projectName -parentPageId $parentPageId
$subpageId = $subpage.id
Write-Host "  - 프로젝트 폴더 '$projectName' 생성 완료"

# 2.5) 표준 SI 산출물 폴더 트리 생성 (00.관리 ~ 99.기타)
$folderTree = [ordered]@{
    "00.관리"     = @("001.제안요청서", "002.기술협상서", "003.계약서", "004.WBS", "050.기타")
    "10.분석"     = @("101.요구사항", "102.관련자료", "150.기타")
    "20.설계"     = @("201.도메인정의서", "202.용어정의서", "203.ERD", "204.화면설계서", "205.메뉴구조도", "206.DB스키마정보", "207.프로그램목록", "208.테이블명세서", "209.클래스다이어그램", "250.기타")
    "30.구현"     = @("301.모듈", "302.인터페이스", "303.표준코드", "304.이관", "305.연계", "306.기타")
    "40.테스트"   = @("401.단위테스트", "402.통합테스트")
    "50.운영전환" = @("501.운영정보", "502.전환일정")
    "60.안정화지원" = @("601.오류내역", "602.보완사항", "603.추가개발")
    "99.기타"     = @("991.기타")
}

Write-Host "  - 표준 폴더 트리 생성 중..."
foreach ($category in $folderTree.Keys) {
    $catPage = New-NotionSubpage -title $category -parentPageId $subpageId
    Start-Sleep -Milliseconds 350
    foreach ($sub in $folderTree[$category]) {
        New-NotionSubpage -title $sub -parentPageId $catPage.id | Out-Null
        Start-Sleep -Milliseconds 350
    }
    Write-Host "    - $category (하위 $($folderTree[$category].Count)개)"
}

# 3) 이 프로젝트 전용 요구사항 DB
$reqProps = @{
    "제목"       = @{ title = @{} }
    "상세내용"   = @{ rich_text = @{} }
    "화면구분"   = @{ select = @{ options = @(
        @{ name = "관리자"; color = "blue" },
        @{ name = "사용자"; color = "green" }
    ) } }
    "우선순위"   = @{ select = @{ options = @(
        @{ name = "상"; color = "red" },
        @{ name = "중"; color = "yellow" },
        @{ name = "하"; color = "gray" }
    ) } }
    "상태"       = @{ select = @{ options = @(
        @{ name = "요구사항등록"; color = "gray" },
        @{ name = "설계중"; color = "blue" },
        @{ name = "개발중"; color = "yellow" },
        @{ name = "테스트중"; color = "orange" },
        @{ name = "완료"; color = "green" }
    ) } }
    "설계서링크" = @{ url = @{} }
}
$reqDb = New-NotionDatabase -title "요구사항" -parentPageId $subpageId -properties $reqProps
$reqDbId = $reqDb.id
Write-Host "  - 요구사항 DB 생성 완료 (프로젝트 폴더 내부)"

# 4) 이 프로젝트 전용 태스크 DB (요구사항과 relation)
$taskProps = @{
    "작업내용" = @{ title = @{} }
    "담당자"   = @{ rich_text = @{} }
    "마감일"   = @{ date = @{} }
    "상태"     = @{ select = @{ options = @(
        @{ name = "대기"; color = "gray" },
        @{ name = "진행"; color = "blue" },
        @{ name = "리뷰"; color = "yellow" },
        @{ name = "완료"; color = "green" }
    ) } }
}
$taskDb = New-NotionDatabase -title "태스크" -parentPageId $subpageId -properties $taskProps
$taskDbId = $taskDb.id
Add-NotionRelationProperty -databaseId $taskDbId -propName "요구사항" -targetDbId $reqDbId
Write-Host "  - 태스크 DB 생성 완료 (프로젝트 폴더 내부, 요구사항 관계 연결)"

# 5) 프로젝트 인덱스 DB에 신규 행 등록 (폴더링크 포함)
$pageBody = @{
    parent = @{ database_id = $projectDbId }
    properties = @{
        "프로젝트명"   = @{ title = @(@{ text = @{ content = $projectName } }) }
        "프로젝트약어" = @{ rich_text = @(@{ text = @{ content = $projectAbbr } }) }
        "고객사"       = @{ rich_text = @(@{ text = @{ content = $client } }) }
        "상태"         = @{ select = @{ name = "제안" } }
        "도메인"       = @{ select = @{ name = $domain } }
        "폴더링크"     = @{ url = $subpage.url }
    }
} | ConvertTo-Json -Depth 10
$pageBodyBytes = [System.Text.Encoding]::UTF8.GetBytes($pageBody)
$page = Invoke-RestMethod -Uri "https://api.notion.com/v1/pages" -Method POST -Headers $headers -Body $pageBodyBytes

# 6) 로컬 캐시에 프로젝트명↔약어 매핑 누적 기록 (향후 스킬이 약어를 조회할 수 있도록)
$cache = Get-Content $cachePath | ConvertFrom-Json
$projects = @()
if ($cache.PSObject.Properties.Name -contains "projects" -and $cache.projects) { $projects = @($cache.projects) }
$projects += @{ name = $projectName; abbr = $projectAbbr }
@{ projectDbId = $projectDbId; projects = $projects } | ConvertTo-Json -Depth 10 | Out-File -FilePath $cachePath -Encoding utf8

Write-Host ""
Write-Host "프로젝트 '$projectName' ($projectAbbr) 등록 완료"
Write-Host "프로젝트 폴더: $($subpage.url)"
Write-Host "인덱스 항목  : $($page.url)"
```

`~/.cms-notion/notion-db-cache.json`에는 프로젝트 인덱스 DB의 ID(전역 재사용)와, 실행할 때마다 누적되는 `projects` 배열(`{name, abbr}` — 프로젝트명↔약어 매핑, 향후 스킬이 약어를 조회하는 용도)을 저장한다.
요구사항/태스크 DB와 표준 폴더 트리(00.관리~99.기타, 총 8개 카테고리 + 35개 하위 폴더)는 실행할 때마다 프로젝트 서브페이지 안에 새로 생성되므로 프로젝트별로 독립된다.
폴더/DB 생성 API 호출이 40여 건 이어지므로 각 호출 사이 350ms 대기를 넣어 Notion API 레이트리밋을 피한다.
실행 후 출력된 "프로젝트 폴더" 링크와 "인덱스 항목" 링크을 그대로 사용자에게 전달한다.
