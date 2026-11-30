// pi-team 워크플로우 (최적화판)
// 흐름:
//   1) Sol (계획 수립 · 구현 지시) — approvedPlan 미제공 시 루프 전 1회 실행
//   2) Gemini 4 Argon 워커 (구현 · 테스트 · 정리) — R2+에서는 resumable 세션 재개 (불가 시 fixBrief 포함 신규 실행)
//   3) Terra (독립 리뷰 · fresh context · 읽기 전용) — R2+에서는 직전 fixBrief 해결 여부 + 회귀 중심 검수
//   4) Sol (직접 검증 · 지적 판정 · accept/fix 결정) — structured output으로 루프 제어
//
// 실행:
//   subagent({ workflow: "~/workflows/team.js", args: { task: "<요청>", cwd: "C:/path/to/repo" } })
// 선택 args:
//   approvedPlan, cwd, maxRounds(기본 3, 1~5), maxRetries(기본 1, 0~3),
//   verifyCommand, stepTimeoutMs(기본 600000), toolTimeoutMs(기본 180000),
//   workerModel / plannerModel / reviewerModel

const task = String(args.task || "").trim();
if (!task) {
	return 'args.task 가 비어 있습니다. subagent({ workflow: "~/workflows/team.js", args: { task: "..." } }) 형태로 요청을 전달하세요.';
}

function clampInt(raw, fallback, min, max) {
	const n = Number(raw);
	if (!Number.isFinite(n) || n === 0 && raw !== 0 && raw !== "0") return fallback;
	const i = Math.trunc(n);
	return Math.max(min, Math.min(max, i));
}

function fmtSec(ms) {
	return `${(ms / 1000).toFixed(1)}s`;
}

function isTransientError(err) {
	const msg = String(err || "");
	return /\b(429|500|502|503|504)\b|RESOURCE_EXHAUSTED|rate[ _-]?limit|quota|overloaded|temporarily unavailable|ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket hang up|fetch failed/i.test(
		msg,
	);
}

function isResumable(res) {
	if (!res || !res.runId) return false;
	return !res.resumability || res.resumability.state === "resumable";
}

const PLANNER = String(args.plannerModel || "openai-codex/gpt-6.2-sol");
const REVIEWER = String(args.reviewerModel || "openai-codex/gpt-6.1-terra");
const WORKER = String(args.workerModel || "google-vertex/gemini-4-argon");
const MAX_ROUNDS = clampInt(args.maxRounds === 0 ? 3 : args.maxRounds, 3, 1, 5);
const MAX_RETRIES = clampInt(args.maxRetries, 1, 0, 3);
const STEP_TIMEOUT_MS = clampInt(args.stepTimeoutMs, 600000, 30000, 1800000);
const TOOL_TIMEOUT_MS = clampInt(args.toolTimeoutMs, 180000, 10000, 600000);
const CWD = args.cwd ? String(args.cwd) : undefined;
const VERIFY_CMD = typeof args.verifyCommand === "string" ? args.verifyCommand.trim() : "";

function childOpts(extra) {
	const o = {
		output: false,
		timeoutMs: STEP_TIMEOUT_MS,
		toolTimeoutMs: TOOL_TIMEOUT_MS,
		...extra,
	};
	if (CWD) o.cwd = CWD;
	return o;
}

function resumeOpts(extra) {
	return {
		output: false,
		timeoutMs: STEP_TIMEOUT_MS,
		...extra,
	};
}

const startedAt = Date.now();
const timings = [];
let totalRetries = 0;

function progress(stage, detail) {
	console.log(`[${stage}] ${detail}`);
	if (typeof emit === "function") {
		emit({ stage, detail, elapsedMs: Date.now() - startedAt });
	}
}

const verifySection = VERIFY_CMD ? `\n[필수 검증 명령]\n${VERIFY_CMD}\n` : "";

// 1) Sol: 계획 수립 · 구현 지시 (읽기 전용, 루프 전 1회)
const approvedPlan = typeof args.approvedPlan === "string" ? args.approvedPlan.trim() : "";
let plan = null;
if (approvedPlan) {
	plan = { ok: true, output: approvedPlan };
	progress("1/4", "승인된 계획 사용 (계획 단계 생략)");
} else {
	progress("1/4", "Sol 계획 수립");
	const planTask =
		`너는 이 팀의 감독(Sol)이다. 아래 유저 요청을 받고 코드베이스를 조사한 뒤 간결하고 실행 가능한 구현 계획을 수립하라. 파일을 수정하거나 별도 계획 파일에 쓰지 말고(읽기 전용) 최종 응답으로만 계획을 출력하라.\n\n` +
		`[유저 요청]\n${task}\n` +
		verifySection +
		`\n[작업 디렉토리] ${CWD || "(현재 cwd)"}\n\n` +
		`효율 규칙: 독립적인 조회 도구는 한 턴에 병렬 호출해 최소 턴으로 끝내라.\n\n` +
		`출력 형식(한국어, 간결하게):\n` +
		`1. 관련 파일/구조 요약 (근거 경로 포함)\n` +
		`2. 번호가 매겨진 구현 단계 — 워커가 바로 실행할 수 있게 구체적으로 작성\n` +
		`3. 검증 방법: 실행할 테스트/구문 검사/런타임 확인 명령과 명확한 성공 기준\n` +
		`4. 워커 주의사항: 범위 외 수정 금지, 검증용 임시 파일(.tmp-*) 및 백그라운드 서버/프로세스 정리`;

	const t0 = Date.now();
	for (let attempt = 0; attempt <= MAX_RETRIES; attempt += 1) {
		const key = attempt === 0 ? "plan" : `plan-retry-${attempt}`;
		plan = await runs.run(
			key,
			childOpts({
				phase: "plan",
				label: attempt === 0 ? "Sol 계획 수립" : `Sol 계획 재시도 ${attempt}`,
				agent: "scout",
				model: PLANNER,
				progress: false,
				task: planTask,
			}),
		);
		if (plan.ok || attempt === MAX_RETRIES || !isTransientError(plan.error)) break;
		totalRetries += 1;
		progress("1/4", `Sol 계획 일시 오류로 재시도 (${attempt + 1}/${MAX_RETRIES}): ${plan.error}`);
	}
	timings.push(`plan ${fmtSec(Date.now() - t0)}`);
	if (!plan.ok) {
		return `계획 수립 실패 (Sol): ${plan.error || "unknown error"}`;
	}
}

let fixBrief = "";
let lastImpl = null;
let lastWorkerRunId = "";
let lastReview = null;
let verdict = null;
let round = 0;

while (round < MAX_ROUNDS) {
	round += 1;

	// 2) 워커: 구현 · 테스트 (R1 신규, R2+ 이전 resumable 워커 재개, 불가 시 fixBrief 포함 신규)
	progress("2/4", `라운드 ${round}/${MAX_ROUNDS} 워커 구현·테스트`);
	const tImpl = Date.now();
	let impl = null;
	const useResume = round > 1 && Boolean(lastWorkerRunId);

	for (let attempt = 0; attempt <= MAX_RETRIES; attempt += 1) {
		const key = attempt === 0 ? `impl-${round}` : `impl-${round}-retry-${attempt}`;
		if (!useResume) {
			const priorFixSection =
				round > 1 && fixBrief
					? `\n[이전 라운드 수정 지시 — 반드시 모두 반영]\n${fixBrief}\n`
					: "";
			const implTask =
				`아래 유저 요청과 감독(Sol)의 계획을 바탕으로 구현하고 검증 테스트를 실행하라. 계획 외의 불필요한 변경은 하지 마라.\n\n` +
				`[유저 요청]\n${task}\n\n` +
				`[구현 계획]\n${plan.output}\n` +
				priorFixSection +
				verifySection +
				`\n[효율 및 정리 규칙]\n` +
				`- 독립적인 읽기/조회 도구는 한 턴에 병렬 호출하고, 연속 검증 명령은 한 번의 bash 호출(\`&&\`)로 묶어 턴 수를 최소화하라.\n` +
				`- 방금 직접 작성/수정한 파일을 확인용으로 다시 읽지 마라.\n` +
				`- 검증용으로 띄운 로컬 서버·백그라운드 프로세스나 임시 파일(.tmp-* 등)은 검증 직후 반드시 정리하라.\n\n` +
				`완료 후 보고: **한국어로만** 간결하게(영어 중복 요약 금지, 10줄 이내) — 변경/생성 파일, 실행한 검증 명령과 실제 결과(종료 코드·핵심 출력), 정리 여부, 남은 이슈.`;

			impl = await runs.run(
				key,
				childOpts({
					phase: "implement",
					label: attempt === 0 ? `워커 구현 R${round}` : `워커 구현 R${round} 재시도 ${attempt}`,
					agent: "worker",
					model: WORKER,
					reads: false,
					progress: false,
					task: implTask,
				}),
			);
		} else {
			const resumeTask =
				`감독(Sol)과 독립 리뷰어(Terra)의 검수 결과, 아래 수정 지시가 내려왔다. 이전 구현 컨텍스트를 유지한 상태에서 지적 항목을 모두 수정하고 재검증하라.\n\n` +
				`[수정 지시]\n${fixBrief}\n` +
				verifySection +
				`\n[효율 및 정리 규칙]\n` +
				`- 수정 대상 파일만 정확히 고치고, 재검증 명령은 한 번의 bash 호출(\`&&\`)로 묶어 실행하라.\n` +
				`- 검증용 서버·백그라운드 프로세스·임시 파일(.tmp-*)은 검증 직후 정리하라.\n\n` +
				`완료 후 보고: **한국어로만** 간결하게(영어 중복 요약 금지, 10줄 이내) — 수정 파일, 각 지적 항목 해결 내용, 재검증 명령과 실제 결과.`;

			impl = await runs.run(
				key,
				resumeOpts({
					phase: "implement",
					label: attempt === 0 ? `워커 수정 R${round}` : `워커 수정 R${round} 재시도 ${attempt}`,
					resume: lastWorkerRunId,
					task: resumeTask,
				}),
			);
		}
		if (impl.ok || attempt === MAX_RETRIES || !isTransientError(impl.error)) break;
		totalRetries += 1;
		progress("2/4", `R${round} 워커 일시 오류로 재시도 (${attempt + 1}/${MAX_RETRIES}): ${impl.error}`);
	}

	timings.push(`R${round}:impl ${fmtSec(Date.now() - tImpl)}`);
	lastImpl = impl;
	if (!impl.ok) {
		return `구현 실패 (라운드 ${round}, 워커): ${impl.error || "unknown error"}\n소요: 총 ${fmtSec(Date.now() - startedAt)} (${timings.join(" · ")})\n\n마지막 구현 보고:\n${impl.output || ""}`;
	}
	if (isResumable(impl)) {
		lastWorkerRunId = impl.runId;
	}

	// 3) Terra: 독립 리뷰 (매 라운드 fresh context, 읽기 전용)
	progress("3/4", `라운드 ${round}/${MAX_ROUNDS} Terra 독립 리뷰`);
	const tReview = Date.now();
	let review = null;
	const reviewScopeNote =
		round > 1 && fixBrief
			? `\n[직전 라운드 수정 지시 (R${round - 1} → R${round})]\n${fixBrief}\n\n` +
				`R${round} 중점: 위 수정 지시가 모두 정확히 반영되었는지 먼저 확인하고, 수정으로 인한 회귀와 blocker/major만 지적하라. 사소한 스타일 의견으로 루프를 연장하지 마라.\n`
			: "";

	const reviewTask =
		`너는 독립 리뷰어(Terra)다. 워커 보고를 그대로 믿지 말고 실제 파일과 코드를 직접 읽어 검수하라. 파일을 절대 수정하지 마라(읽기 전용).\n\n` +
		`[유저 요청]\n${task}\n\n` +
		`[초기 계획]\n${plan.output}\n` +
		reviewScopeNote +
		`\n[워커 구현 보고 (라운드 ${round})]\n${impl.output}\n\n` +
		`효율 규칙: 필요한 파일 읽기와 디렉토리 조회는 한 턴에 병렬 호출하라.\n` +
		`검수 중점:\n` +
		`- 유저 요청 및 계획의 핵심 요구사항 누락/오류 여부\n` +
		`- 코드 정확성, 엣지 케이스, 보안/경로 처리, 문서와 코드 일치 여부\n` +
		`- 작업 폴더 내 불필요한 임시 파일(.tmp-* 등) 잔존 여부\n\n` +
		`출력(한국어, 간결하게): 심각도(blocker / major / minor)별 지적 목록 — 각 항목에 \`파일:라인\`, 구체적 근거, 최소 수정 방법을 명시하라. 지적이 없으면 "이상 없음"과 확인한 파일·근거만 3줄 이내로 답하라.`;

	for (let attempt = 0; attempt <= MAX_RETRIES; attempt += 1) {
		const key = attempt === 0 ? `review-${round}` : `review-${round}-retry-${attempt}`;
		review = await runs.run(
			key,
			childOpts({
				phase: "review",
				label: attempt === 0 ? `Terra 독립 리뷰 R${round}` : `Terra 리뷰 R${round} 재시도 ${attempt}`,
				agent: "reviewer",
				model: REVIEWER,
				task: reviewTask,
			}),
		);
		if (review.ok || attempt === MAX_RETRIES || !isTransientError(review.error)) break;
		totalRetries += 1;
		progress("3/4", `R${round} Terra 일시 오류로 재시도 (${attempt + 1}/${MAX_RETRIES}): ${review.error}`);
	}

	timings.push(`R${round}:review ${fmtSec(Date.now() - tReview)}`);
	lastReview = review;
	if (!review.ok) {
		return `독립 리뷰 실패 (라운드 ${round}, Terra): ${review.error || "unknown error"}\n소요: 총 ${fmtSec(Date.now() - startedAt)} (${timings.join(" · ")})`;
	}

	// 4) Sol: 실제 검증 · 리뷰 지적 판정 · accept/fix 결정 (structured verdict)
	progress("4/4", `라운드 ${round}/${MAX_ROUNDS} Sol 검증 및 판정`);
	const tJudge = Date.now();
	let judge = null;
	const verdictFixContext =
		round > 1 && fixBrief
			? `\n[직전 라운드 수정 지시 (반영 여부 1:1 확인)]\n${fixBrief}\n`
			: "";

	const judgeTask =
		`너는 감독(Sol)이다. 워커의 구현 결과와 독립 리뷰어(Terra)의 지적을 최종 대조·검증하고 판정하라. 프로젝트 소스 파일이나 별도 보고서 파일은 절대 수정/생성하지 마라(읽기 전용 검증만 수행, 결과는 structured_output으로만 제출).\n\n` +
		`[유저 요청]\n${task}\n\n` +
		`[초기 계획]\n${plan.output}\n` +
		verdictFixContext +
		verifySection +
		`\n[워커 보고 (라운드 ${round})]\n${impl.output}\n\n` +
		`[Terra 독립 리뷰 (라운드 ${round})]\n${review.output}\n\n` +
		`효율 규칙:\n` +
		`- 파일 확인과 구문/테스트 재실행은 가능한 한 번의 턴(병렬 읽기 + \`&&\`로 묶은 단일 bash 호출)으로 끝내라.\n` +
		`- 백그라운드 서버/프로세스 잔존 확인은 계획이나 워커가 실제로 서버·백그라운드 프로세스를 띄운 경우에만 수행하라.\n\n` +
		`판정 기준:\n` +
		`1. 변경된 파일과 검증 명령을 직접 확인하고, Terra의 각 지적(blocker/major/minor)의 유효성(채택/기각)을 판정하라.\n` +
		`2. 미해결 blocker 또는 major가 있거나 핵심 요구사항·검증이 미충족이면 status="fix"로 두고, fixes 배열에 즉시 실행 가능한 수정 지시(파일 경로와 변경 내용)만 담아라.\n` +
		`3. 모든 핵심 요구사항·검증이 충족되고 미해결 blocker/major가 없으면 status="accept"로 판정하라. minor만 남았을 때는 루프를 연장하지 말고 accept 후 summary에 기록하라.`;

	for (let attempt = 0; attempt <= MAX_RETRIES; attempt += 1) {
		const key = attempt === 0 ? `verdict-${round}` : `verdict-${round}-retry-${attempt}`;
		judge = await runs.run(
			key,
			childOpts({
				phase: "verdict",
				label: attempt === 0 ? `Sol 판정 R${round}` : `Sol 판정 R${round} 재시도 ${attempt}`,
				agent: "scout",
				model: PLANNER,
				progress: false,
				outputSchema: {
					type: "object",
					properties: {
						status: { type: "string", enum: ["accept", "fix"] },
						summary: { type: "string" },
						fixes: { type: "array", items: { type: "string" } },
					},
					required: ["status", "summary"],
				},
				task: judgeTask,
			}),
		);
		if (judge.ok || attempt === MAX_RETRIES || !isTransientError(judge.error)) break;
		totalRetries += 1;
		progress("4/4", `R${round} Sol 판정 일시 오류로 재시도 (${attempt + 1}/${MAX_RETRIES}): ${judge.error}`);
	}

	timings.push(`R${round}:verdict ${fmtSec(Date.now() - tJudge)}`);
	if (!judge.ok) {
		return `판정 실패 (라운드 ${round}, Sol): ${judge.error || "unknown error"}\n소요: 총 ${fmtSec(Date.now() - startedAt)} (${timings.join(" · ")})`;
	}
	verdict = judge.structuredOutput || null;
	if (!verdict || !verdict.status) {
		return `판정 결과 파싱 실패 (라운드 ${round}). 원문:\n${judge.output || ""}`;
	}

	if (verdict.status === "accept") {
		break;
	}
	fixBrief =
		(verdict.fixes || [])
			.map(function (f, i) {
				return `${i + 1}. ${f}`;
			})
			.join("\n") || String(verdict.summary || "");
}

const totalMs = Date.now() - startedAt;
const accepted = verdict && verdict.status === "accept";
const lines = [];
lines.push(
	accepted
		? "✅ pi-team 완료 — 요구사항·검증 충족 (Sol 판정: accept)"
		: `⚠️ pi-team 종료 — 최대 라운드(${MAX_ROUNDS}) 도달, 미해결 지적 존재 (Sol 판정: fix)`,
);
lines.push(
	`라운드: ${round}/${MAX_ROUNDS} | 소요: ${fmtSec(totalMs)} (${timings.join(" · ")})${totalRetries ? ` | 재시도: ${totalRetries}회` : ""}`,
);
lines.push(
	`역할: 계획·판정 Sol(${PLANNER}) / 구현 워커(${WORKER}) / 리뷰 Terra(${REVIEWER})`,
);
lines.push("");
lines.push("[최종 판정 요약]");
lines.push(String((verdict && verdict.summary) || "(없음)"));
if (!accepted && verdict && verdict.fixes && verdict.fixes.length) {
	lines.push("");
	lines.push("[남은 수정 지시]");
	for (const f of verdict.fixes) lines.push(`- ${f}`);
}
lines.push("");
lines.push("[마지막 구현 보고]");
lines.push(String((lastImpl && lastImpl.output) || ""));
lines.push("");
lines.push("[마지막 독립 리뷰]");
lines.push(String((lastReview && lastReview.output) || ""));
return lines.join("\n");
