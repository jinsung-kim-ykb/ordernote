#!/usr/bin/env node
// 두 AI 방식 비교(3단계 6-C): 지금의 "한 번 호출" 방식과 "도구" 방식을 같은 정답셋(샘플 주문 20건)으로 잰다.
//
//   ANTHROPIC_API_KEY=... node scripts/eval-ai.mjs            실제 Claude API 로 잰다(자기 PC 에서. 키는 환경변수로만 — 채팅·커밋에 붙여넣지 않는다)
//   node scripts/eval-ai.mjs --fake                           가짜 모델로 스크립트가 끝까지 도는지만 본다(숫자는 의미 없음)
//
//   옵션
//     --model <모델 ID>      기본: 환경변수 ORDERNOTE_MODEL, 없으면 서버와 같은 기본 모델
//     --sizes 50,2000        잴 품목 사전 크기들. 50 = 샘플 사전 그대로, 그보다 크면 시험용 품목을 채워 넣는다(기본 50,2000)
//     --only now,single,tools  잴 방식만 고른다(rule 은 항상 같이 나온다 — 비용이 없다)
//     --concurrency <n>      한 번에 부르는 주문 수(기본 1: 차례로 불러야 프롬프트 캐시가 맞는지 볼 수 있다)
//     --out <파일>           결과 표(마크다운)를 파일로도 쓴다 → README 의 3단계 절에 붙인다
//
// 재는 방식
//   rule    기본(규칙) 엔진 — 참고용
//   now     지금: 한 번 호출, 1·2단계의 프롬프트 배치(품목 마스터가 주문 글과 같은 메시지 안에 있다. 캐시 없음)
//   single  한 번 호출 + 프롬프트 캐싱 배치(3단계에서 서버가 쓰는 것: 시스템 규칙 → 품목 마스터(캐시) → 주문 글)
//   tools   도구 방식(품목 찾기·거래처 이력·결과 제출)
//
// 통과 기준 (docs/STAGE3.md 6-C)
//   잘못 매칭 0건 — 하나라도 있으면 그 방식은 쓰지 않는다
//   줄 기준 자동 처리율이 지금(now)보다 낮아지지 않는다
//   주문 1건당 토큰과 걸린 시간은 표로 본다 → "도구 방식을 언제 쓰나"(ORDERNOTE_TOOLS_MIN_ITEMS)를 사람이 정한다
//
// 호출은 서버 함수와 같은 코드로 한다: 프롬프트·도구·검증은 supabase/functions/_shared/ai-core.mjs, 요청 모양은 anthropic-call.mjs,
// 전송은 Anthropic SDK(web/vendor 의 번들). 품목 맞추기는 core.js 의 매칭 로직이 한다(화면·서버와 같다).
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { AiError, DEFAULT_MODEL, localResult, readWithAi } from "../supabase/functions/_shared/ai-core.mjs";
import { makeCallModel } from "../supabase/functions/_shared/anthropic-call.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
const ON = require("../web/core.js");
const Store = require("../web/store.js");
const read = (p) => fs.readFileSync(path.join(root, p), "utf8");

// ------------------------------------------------------------ 옵션
const argv = process.argv.slice(2);
const flag = (name) => argv.includes(`--${name}`);
const opt = (name, fallback) => { const i = argv.indexOf(`--${name}`); return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : fallback; };
const FAKE = flag("fake");
const MODEL = opt("model", process.env.ORDERNOTE_MODEL || DEFAULT_MODEL);
const SIZES = opt("sizes", "50,2000").split(",").map((s) => Number.parseInt(s, 10)).filter((n) => Number.isFinite(n) && n >= 1);
const ONLY = opt("only", "now,single,tools").split(",").map((s) => s.trim()).filter((m) => ["now", "single", "tools"].includes(m));
const CONCURRENCY = Math.max(1, Number.parseInt(opt("concurrency", "1"), 10) || 1);
const OUT = opt("out", "");
const METHOD_LABEL = { rule: "기본(규칙) — 참고", now: "지금: 한 번 호출", single: "한 번 호출 + 캐싱 배치", tools: "도구 방식" };

if (flag("help") || flag("h")) { console.log(read("scripts/eval-ai.mjs").split("\n").filter((l) => l.startsWith("//")).map((l) => l.slice(3)).join("\n")); process.exit(0); }
if (!FAKE && !process.env.ANTHROPIC_API_KEY) {
  console.error("ANTHROPIC_API_KEY 환경변수가 없습니다.\n  실제 API 로 재려면:  ANTHROPIC_API_KEY=... node scripts/eval-ai.mjs\n  스크립트만 확인하려면:  node scripts/eval-ai.mjs --fake\n(키는 채팅·이슈·커밋에 붙여넣지 마세요.)");
  process.exit(2);
}

// ------------------------------------------------------------ 자료: 샘플 사전·직전 주문·주문 20건·정답셋
const sampleItems = ON.loadItems(read("data/items.csv"));
const historyJson = read("data/history.json");
const gold = JSON.parse(read("data/expected.json"));
const ordersText = read("input/orders.txt");

/** 시험용 품목(정답셋에 영향을 주지 않는 이름). 샘플 사전 뒤에 n 개가 될 때까지 채운다. 같은 입력이면 항상 같은 사전이 나온다. */
function fillerItems(count) {
  const kinds = ["냉동", "수입", "건조", "훈제", "유기농", "업소용", "대용량", "소포장", "프리미엄", "행사용"];
  const nouns = ["망고", "키위", "아보카도", "블루베리", "파인애플", "연어", "참치", "쭈꾸미", "가리비", "모짜렐라", "체다치즈", "버터", "요거트", "파스타면", "올리브", "케첩", "머스타드", "돈까스", "교자만두", "어묵",
    "미역", "다시마", "황태", "쥐포", "땅콩", "아몬드", "호두", "건포도", "초콜릿", "시럽"];
  const specs = [["500g", "봉"], ["1kg", "봉"], ["2kg", "박스"], ["5kg", "박스"], ["10kg", "박스"], ["1L", "병"], ["1.8L", "통"]];
  const out = [];
  for (let i = 0; out.length < count; i++) {
    const kind = kinds[i % kinds.length], noun = nouns[Math.floor(i / kinds.length) % nouns.length], [spec, unit] = specs[Math.floor(i / (kinds.length * nouns.length)) % specs.length];
    const round = Math.floor(i / (kinds.length * nouns.length * specs.length));
    out.push({ 품목코드: `X${String(i + 1).padStart(5, "0")}`, 품목명: `${kind}${noun}${spec}${round ? `-${round + 1}` : ""}`, 규격: spec, 단위: unit, 별칭: [] });
  }
  return out;
}

function workspaceOf(size) {
  const ws = Store.loadSample(Store.blank(), { items: read("data/items.csv"), history: historyJson, orders: "" });
  if (size > sampleItems.length) ws.items = ws.items.concat(fillerItems(size - sampleItems.length).map(Store.normalizeItem));
  return ws;
}

// ------------------------------------------------------------ 모델
let callModel;
if (FAKE) {
  // 가짜 모델: 규칙 엔진이 읽은 것을 그대로 답한다. 도구 방식에서는 품목을 몇 개 찾아 보고 제출한다. 토큰 수는 글자 수로 어림한 값이다.
  const current = { rule: null };      // 지금 재고 있는 사전의 규칙 엔진(measure 가 넣는다)
  let seq = 0;
  callModel = makeCallModel(async (params) => {
    const first = params.messages[0].content;
    const client = /거래처: (.*)\n/.exec(first)[1], at = /수신시각: (.*)\n/.exec(first)[1], body = /\[메시지\]\n([\s\S]*)$/.exec(first)[1];
    const rule = current.rule;
    const order = ON.parseOrders(`[${client}] [${at}]\n${body}\n---\n`)[0];
    const lines = (await rule.extract(order)).lines;
    const usage = { input_tokens: Math.ceil(JSON.stringify(params).length / 2), output_tokens: Math.ceil(JSON.stringify(lines).length / 2) };
    if (!params.tools) return { content: [{ type: "text", text: JSON.stringify({ lines }) }], stop_reason: "end_turn", usage };
    const asked = params.messages.length > 1;
    const uses = asked ? [{ type: "tool_use", id: `toolu_${++seq}`, name: "submit_order", input: { lines } }]
      : [...lines.slice(0, 3).map((l) => ({ type: "tool_use", id: `toolu_${++seq}`, name: "find_items", input: { 표현: l.품목명_원문.slice(0, 40) } })),
        { type: "tool_use", id: `toolu_${++seq}`, name: "client_history", input: {} }];
    return { content: uses, stop_reason: "tool_use", usage };
  });
  callModel.current = current;
} else {
  // npm 으로 설치한 SDK 가 있으면 그것을, 없으면 저장소에 든 번들(web/vendor)을 쓴다 — 따로 설치하지 않아도 돈다
  let Anthropic;
  try { ({ default: Anthropic } = await import("@anthropic-ai/sdk")); }
  catch { ({ default: Anthropic } = await import("../web/vendor/anthropic-sdk.mjs")); }
  const client = new Anthropic({ maxRetries: 2, timeout: 60_000 });      // 키는 환경변수 ANTHROPIC_API_KEY 에서 SDK 가 읽는다
  callModel = makeCallModel((params) => client.messages.create(params), (code, status) => console.error(`  (Claude API 오류: ${code} ${status || ""})`));
}

// ------------------------------------------------------------ 한 방식 재기
async function measure(method, ws, orders) {
  const catalog = new ON.Catalog(ws.items, ws.clientAliases);
  const history = Store.history(ws);
  const rule = new ON.RuleExtractor(catalog, history);
  if (FAKE) callModel.current.rule = rule;
  const total = { orders: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, ms: 0, turns: 0, toolCalls: 0, failed: 0, failCodes: {} };
  const add = (stats) => { if (!stats) return; total.input += stats.input_tokens; total.output += stats.output_tokens; total.cacheRead += stats.cache_read_tokens; total.cacheWrite += stats.cache_write_tokens; total.turns += stats.turns; total.toolCalls += stats.tool_calls; };
  const fail = async (order, code) => { total.failed++; total.failCodes[code] = (total.failCodes[code] || 0) + 1; return rule.extract(order); };      // 서버와 같이: 실패한 주문은 규칙 엔진 결과로
  const extractor = {
    name: METHOD_LABEL[method],
    async extract(order) {
      if (method === "rule") return rule.extract(order);
      total.orders++;
      const t0 = performance.now();
      try {
        const local = await localResult(order, rule);
        if (local) return local.ext;
        if (method === "now") {
          // 1·2단계의 요청 그대로: 시스템 = SYSTEM_PROMPT, 사용자 = llmPrompt(품목 마스터 포함), 캐시 표시 없음
          const res = await callModel({ kind: "single", model: MODEL, system: ON.SYSTEM_PROMPT, user: ON.llmPrompt(order, history, catalog), schema: ON.ORDER_SCHEMA });
          add({ input_tokens: res.usage.input_tokens, output_tokens: res.usage.output_tokens, cache_read_tokens: res.usage.cache_read_input_tokens, cache_write_tokens: res.usage.cache_creation_input_tokens, turns: 1, tool_calls: 0 });
          if (res.stopReason === "refusal" || res.stopReason === "max_tokens") return await fail(order, res.stopReason);
          try { return ON.validateExtracted(JSON.parse(res.text), order); } catch { return await fail(order, "invalid_output"); }
        }
        const env = method === "tools" ? { ORDERNOTE_TOOLS_MIN_ITEMS: "1", ORDERNOTE_TOOLS_MAX_MS: "60000" } : {};
        const r = await readWithAi({ order, ws, catalog, history, model: MODEL, callModel, env });
        add(r.stats);
        return r.ext;
      } catch (e) {
        if (e instanceof AiError) add(e.stats);
        return await fail(order, e && e.code ? e.code : "error");
      } finally { total.ms += performance.now() - t0; }
    },
  };
  const res = await ON.runOrders({ orders: orders.map((o) => ({ ...o })), catalog, history, extractor, concurrency: method === "rule" ? Infinity : CONCURRENCY });
  const ev = ON.evaluate(res.resolved, res.orders, gold);
  return { method, items: ws.items.length, wrong: ev.wrong.length, missed: ev.missed.length, pendingDiff: ev.pendingDiff.length, lines: res.summary.lines, autoLines: res.summary.autoLines, pendingLines: res.summary.pendingLines, ...total, wrongList: ev.wrong };
}

// ------------------------------------------------------------ 실행
const baseOrders = ON.parseOrders(ordersText);
const results = [];
console.error(`${FAKE ? "가짜 모델" : `모델 ${MODEL}`} · 주문 ${baseOrders.length}건 · 사전 크기 ${SIZES.join(", ")} · 방식 ${["rule", ...ONLY].join(", ")}${FAKE ? "" : ` · 예상 호출: 주문 ${baseOrders.length * SIZES.length * ONLY.length}건(도구 방식은 주문당 여러 번)`}`);
for (const size of SIZES) {
  const ws = workspaceOf(size);
  // 시험용 품목을 채운 사전에서도 정답셋이 그대로 맞는지(규칙 엔진으로) 먼저 확인한다. 안 맞으면 그 크기는 재지 않는다.
  const ruleRow = await measure("rule", ws, baseOrders);
  if (ruleRow.wrong || ruleRow.missed || ruleRow.pendingDiff) {
    console.error(`사전 ${ws.items.length}개: 채워 넣은 시험용 품목 때문에 규칙 엔진의 정답셋 결과가 달라집니다(잘못 ${ruleRow.wrong}, 누락 ${ruleRow.missed}, 확인 필요 차이 ${ruleRow.pendingDiff}). 이 크기는 건너뜁니다.`);
    continue;
  }
  results.push(ruleRow);
  for (const method of ONLY) {
    console.error(`  사전 ${ws.items.length}개 · ${METHOD_LABEL[method]} …`);
    results.push(await measure(method, ws, baseOrders));
  }
}

// ------------------------------------------------------------ 표
const pct = (a, b) => (b ? `${((a / b) * 100).toFixed(1)}%` : "–");
const per = (v, n) => (n ? Math.round(v / n).toLocaleString("en-US") : "–");
function verdict(r) {
  if (r.method === "rule") return "–";
  const now = results.find((x) => x.items === r.items && x.method === "now");
  const reasons = [];
  if (r.wrong) reasons.push(`잘못 매칭 ${r.wrong}건`);
  if (r.method !== "now" && now && r.autoLines / r.lines < now.autoLines / now.lines) reasons.push("자동 처리율이 지금보다 낮음");
  return reasons.length ? `쓰지 않음(${reasons.join(", ")})` : r.method === "now" ? "기준" : now ? "통과" : "통과(잘못 매칭 0건 — '지금'과는 비교하지 않음)";
}
const header = ["품목 수", "방식", "잘못 매칭", "누락", "확인 필요 차이", "자동 처리율(줄)", "입력 토큰/주문", "그중 캐시 읽기", "캐시 쓰기", "출력 토큰/주문", "시간/주문(초)", "모델 왕복/주문", "도구 호출/주문", "AI 실패 → 규칙", "판정"];
const rows = results.map((r) => {
  const ai = r.method !== "rule";
  const inputAll = r.input + r.cacheRead + r.cacheWrite;      // 입력 전체 = 캐시되지 않은 입력 + 캐시에서 읽은 것 + 캐시에 새로 쓴 것
  return [r.items, METHOD_LABEL[r.method], r.wrong, r.missed, r.pendingDiff, `${pct(r.autoLines, r.lines)} (${r.autoLines}/${r.lines})`,
    ai ? per(inputAll, r.orders) : "–", ai ? per(r.cacheRead, r.orders) : "–", ai ? per(r.cacheWrite, r.orders) : "–", ai ? per(r.output, r.orders) : "–",
    ai ? (r.ms / 1000 / (r.orders || 1)).toFixed(2) : "–", ai ? (r.turns / (r.orders || 1)).toFixed(1) : "–", ai ? (r.toolCalls / (r.orders || 1)).toFixed(1) : "–",
    ai ? (r.failed ? `${r.failed}건 (${Object.entries(r.failCodes).map(([k, v]) => `${k} ${v}`).join(", ")})` : "0") : "–", verdict(r)];
});
const table = [`| ${header.join(" | ")} |`, `|${header.map(() => "---").join("|")}|`, ...rows.map((r) => `| ${r.join(" | ")} |`)].join("\n");
const title = FAKE
  ? "**가짜 모델로 돌린 결과 — 스크립트가 끝까지 도는지만 확인한 것이고, 숫자(정확도·토큰·시간)는 의미가 없습니다.**"
  : `비교 결과 — 모델 \`${MODEL}\`, 주문 ${baseOrders.length}건(샘플 정답셋), ${new Date().toISOString().slice(0, 10)}`;
const notes = [
  "- 잘못 매칭이 1건이라도 있는 방식은 쓰지 않는다. 자동 처리율은 '지금: 한 번 호출'보다 낮아지면 안 된다.",
  "- 입력 토큰/주문은 캐시 읽기·쓰기를 합친 값이다. 캐시 읽기가 0이면 프롬프트 캐시가 맞지 않은 것이다(접두부가 모델의 최소 길이보다 짧거나, 호출 사이가 5분을 넘었거나).",
  "- 'AI 실패 → 규칙'은 시간 초과·형식 오류·도구 상한 등으로 그 주문을 규칙 엔진 결과로 대신한 건수다(서버도 같은 식으로 처리한다).",
  "- 도구 방식을 켜려면 서버 비밀값 `ORDERNOTE_TOOLS_MIN_ITEMS` 에 '품목 수가 이 값 이상이면 도구 방식'의 기준을 넣는다. 넣지 않으면 쓰지 않는다.",
].join("\n");
const wrongs = results.filter((r) => r.wrong).map((r) => `- 사전 ${r.items}개 · ${METHOD_LABEL[r.method]}: ${r.wrongList.map(([n, x]) => `#${n} ${x}`).join(", ")}`).join("\n");
const output = `${title}\n\n${table}\n\n${notes}${wrongs ? `\n\n잘못 매칭 내역(주문 번호 품목코드:수량)\n${wrongs}` : ""}\n`;
console.log(output);
if (OUT) { fs.writeFileSync(path.resolve(OUT), output); console.error(`결과 표를 ${OUT} 에 썼습니다.`); }

// 가짜 모델로 돌렸을 때는 스크립트 자체의 확인: 모든 방식이 정답셋과 맞아야 한다(가짜 모델은 규칙 엔진의 답을 그대로 낸다)
if (FAKE && results.some((r) => r.wrong || r.missed || r.pendingDiff || r.failed)) { console.error("가짜 모델인데 정답셋과 다릅니다 — 스크립트나 해석기에 문제가 있습니다."); process.exit(1); }
if (!results.length) process.exit(1);
