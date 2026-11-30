# pi-team

[Pi](https://github.com/badlogic/pi-mono) + `pi-subagents` 기반의 멀티 에이전트 협업 구조입니다.  
감독(계획·판정) · 구현 워커 · 독립 리뷰어로 역할을 분리하고, 구조화된 판정(`accept` / `fix`)과 세션 재개(resume)를 통해 반복 수렴하는 개발 워크플로우를 제공합니다.

## 아키텍처

```text
[사용자]
   │  /pi-team 또는 pi-team CLI (Sol 계획 모드)
   ▼
[1. 계획 (Sol · 읽기 전용)] ─── approvedPlan 제공 시 생략
   │
   ▼
┌─────────────── 최대 maxRounds (기본 3, 1~5) ───────────────┐
│                                                            │
│  [2. 구현·테스트 (Worker)]                                  │
│     • R1: 신규 워커 세션                                    │
│     • R2+: 이전 resumable 세션 재개 (불가 시 fixBrief 신규)  │
│                    │                                       │
│                    ▼                                       │
│  [3. 독립 리뷰 (Terra · fresh context · 읽기 전용)]          │
│     • 코드/파일 직접 확인, blocker/major/minor 분류          │
│     • R2+: 직전 fixBrief 해결 여부 + 회귀 중심 검수          │
│                    │                                       │
│                    ▼                                       │
│  [4. 직접 검증 및 판정 (Sol · 읽기 전용 · Structured Output)]│
│     • { status: "accept" | "fix", summary, fixes[] }       │
│     • status === "accept" → 즉시 완료                       │
│     • status === "fix"    → fixBrief 생성 후 다음 라운드    │
└────────────────────────────────────────────────────────────┘
```

## 기본 역할 및 모델

| 역할 | 기본 모델 | 에이전트 | 권한 | 비고 |
| --- | --- | --- | --- | --- |
| 감독 (계획·판정) | `openai-codex/gpt-6.2-sol` | `scout` | 읽기 전용 | 계획 수립, 직접 재검증, `accept`/`fix` 판정 |
| 구현 워커 | `google-vertex/gemini-4-argon` | `worker` | 읽기·쓰기·실행 | 구현·테스트·정리, R2+ 세션 재개 |
| 독립 리뷰어 | `openai-codex/gpt-6.1-terra` | `reviewer` | 읽기 전용 | 매 라운드 fresh context로 독립 검수 |

> 워커 모델은 `workerModel` 인자로 언제든 교체할 수 있습니다. 함께 포함된 `extensions/auto-router.ts`를 사용하면 `workerModel: "router/auto"`로 작업 유형별 자동 모델 라우팅도 가능합니다.

## 디렉토리 구조

```text
pi-team/
├── workflows/
│   └── team.js              # 핵심 멀티 에이전트 워크플로우 스크립트
├── extensions/
│   ├── pi-team.ts           # /pi-team 커맨드 & --pi-team 플래그 (Sol 계획 모드)
│   └── auto-router.ts       # (선택) router/auto 가상 모델 라우터 확장
└── bin/
    ├── pi-team              # POSIX 셸 런처
    └── pi-team.cmd          # Windows CMD 런처
```

## 설치

전제 조건: Pi 설치 및 `pi-subagents` 패키지 활성화 (`~/.pi/agent/settings.json`의 `packages`에 `"npm:pi-subagents"` 포함).

### 1. 파일 배치

```bash
# 워크플로우 배치
mkdir -p ~/workflows
cp workflows/team.js ~/workflows/team.js

# Pi 확장 배치
mkdir -p ~/.pi/agent/extensions
cp extensions/pi-team.ts ~/.pi/agent/extensions/
# (선택) router/auto 사용 시
cp extensions/auto-router.ts ~/.pi/agent/extensions/

# CLI 런처 배치 (PATH에 ~/.pi/agent/bin 포함 필요)
mkdir -p ~/.pi/agent/bin
cp bin/pi-team bin/pi-team.cmd ~/.pi/agent/bin/
chmod +x ~/.pi/agent/bin/pi-team
```

> 워크플로우 경로를 다르게 두고 싶다면 환경 변수 `PI_TEAM_WORKFLOW`로 지정할 수 있습니다.

### 2. Vertex AI 워커 사용 시 (기본값)

기본 워커(`google-vertex/gemini-4-argon`)를 사용하려면 환경 변수와 Application Default Credentials(ADC)를 설정합니다.

```bash
export GOOGLE_CLOUD_PROJECT=<your-gcp-project>
export GOOGLE_CLOUD_LOCATION=global
```

## 사용법

### 방법 1: 대화형 계획 모드 (권장)

CLI 런처로 바로 시작하거나, 실행 중인 Pi 세션에서 `/pi-team`을 입력합니다.

```bash
pi-team
```

또는 Pi 내부에서:

```text
/pi-team <작업 설명>
```

1. Sol 감독이 요구사항을 논의하고 코드를 조사한 뒤 구현 계획을 제안합니다(이 단계에서는 파일을 수정하지 않음).
2. 사용자가 계획을 **명시적으로 승인**하면, 승인된 계획(`approvedPlan`)을 담아 `workflows/team.js`를 비동기로 자동 실행합니다.
3. 계획 모드를 종료하려면 `/pi-team off`를 입력합니다.

### 방법 2: 워크플로우 직접 호출

Pi 세션에서 `subagent` 도구로 직접 실행할 수 있습니다.

```js
subagent({
  workflow: "~/workflows/team.js",
  args: {
    task: "구현할 작업 설명",
    cwd: "/path/to/repo"
  },
  async: true
})
```

## 워크플로우 인자 (`args`)

| 인자 | 필수 | 기본값 | 설명 |
| --- | --- | --- | --- |
| `task` | 예 | - | 구현할 요청 및 수락 기준 |
| `cwd` | 아니오 | 현재 디렉토리 | 작업 대상 프로젝트 경로 |
| `approvedPlan` | 아니오 | `""` | 사전 승인된 계획 전문. 비어 있지 않으면 1단계(Sol 계획)를 생략 |
| `maxRounds` | 아니오 | `3` | 최대 구현-리뷰-판정 라운드 수 (`1`~`5`) |
| `maxRetries` | 아니오 | `1` | 429/5xx/네트워크 일시 오류 시 단계별 재시도 횟수 (`0`~`3`) |
| `verifyCommand` | 아니오 | `""` | 워커와 판정 단계에서 필수로 실행할 검증 명령 |
| `stepTimeoutMs` | 아니오 | `600000` | 단계별 타임아웃 (ms, `30000`~`1800000`) |
| `toolTimeoutMs` | 아니오 | `180000` | 도구 호출 타임아웃 (ms, `10000`~`600000`) |
| `plannerModel` | 아니오 | `openai-codex/gpt-6.2-sol` | 계획·판정 모델 오버라이드 |
| `workerModel` | 아니오 | `google-vertex/gemini-4-argon` | 구현 워커 모델 오버라이드 (예: `router/auto`, `opencode-go/glm-5.3`) |
| `reviewerModel` | 아니오 | `openai-codex/gpt-6.1-terra` | 독립 리뷰어 모델 오버라이드 |

## 주요 설계 특징

- **컨텍스트 분리**: 구현 워커는 R2+에서 이전 세션을 재개(`resume`)해 맥락을 유지하고, 독립 리뷰어(Terra)는 매 라운드 fresh context로 편향 없이 검수합니다.
- **구조화 판정 제어**: Sol 판정 단계에서 JSON 스키마(`{ status, summary, fixes[] }`)를 강제해 루프 종료와 수정 지시 전달을 결정론적으로 제어합니다.
- **일시 오류 자동 복구**: 429, 5xx, rate limit, 네트워크 일시 오류를 감지해 새 run key로 자동 재시도합니다.
- **불필요한 산출물 턴 제거**: 모든 단계에 `output: false`를 적용해 파일 쓰기 오버헤드를 줄이고, 단계별 소요 시간 요약을 최종 보고에 포함합니다.
