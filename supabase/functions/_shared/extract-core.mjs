// AI 해석 서버 함수(extract)의 알맹이. 실행 환경(Deno Edge Function / Node 테스트)과 떨어져 있어서 가짜 DB·가짜 모델로 테스트한다.
//
// 지키는 것
//  * 브라우저는 프롬프트를 보내지 못한다. 받는 것은 주문 원문·거래처·수신시각·기본 납품일 네 가지뿐이고, 그 밖의 키가 있으면 거절한다.
//    프롬프트는 서버가 core.js 의 SYSTEM_PROMPT · llmPromptParts · ORDER_SCHEMA 로 만든다(아무 프롬프트나 대신 실행해 주는 통로가 아니다).
//  * 품목 사전·직전 주문은 DB 에서 그 사용자의 유통사 것을 읽는다(브라우저가 보낸 것을 믿지 않는다). 읽은 값은 Store.migrate 를 거친다.
//  * 결과는 core.js 의 validateExtracted 로 검증해서 돌려준다.
//  * 유통사별 하루 호출 상한, 호출 기록(유통사·시각·토큰 수·성공 여부)은 DB 함수(ai_begin_call / ai_finish_call2)가 맡는다.
//  * 오류 응답에는 오류 이름만 담는다. 키·업스트림 메시지·SQL 같은 내부 정보는 담지 않는다.
//
// 3단계: 모델을 부르는 부분은 서버 자동 처리와 같이 쓰는 ai-core.mjs 로 옮겼다.
//  * 한 번 호출 방식은 품목 마스터를 앞에 두어 프롬프트 캐싱이 되게 한다(내용은 같고 순서만 다르다).
//  * 품목 수가 정해 둔 기준(ORDERNOTE_TOOLS_MIN_ITEMS) 이상이면 도구 방식으로 읽는다. 기준을 정해 두지 않으면 쓰지 않는다.
//  * 사진만 있는 주문, 지시문처럼 보이는 문장이 든 주문은 모델을 부르지 않고 끝낸다.
//
// core.js · store.js 는 web/ 의 것을 그대로 복사한 파일이다(scripts/sync-shared.mjs). 직접 고치지 말 것.
import "./core.js";
import "./store.js";
import { AiError, DEFAULT_DAILY_LIMIT, DEFAULT_MODEL, dailyLimit, localResult, modelName, readWithAi, singlePrompt, statsMeta } from "./ai-core.mjs";

const ON = globalThis.OrderNote;
const Store = globalThis.OrderNoteStore;

export { DEFAULT_DAILY_LIMIT, DEFAULT_MODEL, dailyLimit };
export const MAX_BODY_CHARS = 4000;      // core.js 의 llmPromptParts 가 프롬프트에 넣는 주문 본문 길이와 같다
export const MAX_CLIENT_CHARS = 60;
export const MAX_REQUEST_BYTES = 20_000;
const ALLOWED_KEYS = ["거래처", "수신시각", "본문", "납품일기본"];

export class HttpError extends Error {
  constructor(status, code, extra) { super(code); this.name = "HttpError"; this.status = status; this.code = code; this.extra = extra || {}; }
}

const isObj = (v) => !!v && typeof v === "object" && !Array.isArray(v);
function validYmd(y, mo, d) {
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

/** 요청 본문을 검증해 core.js 가 쓰는 주문 객체로 만든다. 형식이 틀리면 400. */
export function parseRequest(body) {
  const bad = (why) => new HttpError(400, "invalid_input", { why });
  if (!isObj(body)) throw bad("body");
  for (const k of Object.keys(body)) if (!ALLOWED_KEYS.includes(k)) throw bad("unknown_key");     // prompt·system·model 같은 것은 받지 않는다
  const client = typeof body.거래처 === "string" ? body.거래처.trim() : "";
  if (!client || client.length > MAX_CLIENT_CHARS) throw bad("거래처");
  if (typeof body.본문 !== "string" || !body.본문.trim()) throw bad("본문");
  if (body.본문.length > MAX_BODY_CHARS) throw bad("too_long");
  const t = typeof body.수신시각 === "string" ? /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})$/.exec(body.수신시각) : null;
  if (!t || !validYmd(+t[1], +t[2], +t[3]) || +t[4] > 23 || +t[5] > 59) throw bad("수신시각");
  const order = {
    순번: 1, 거래처: client,
    수신시각: { y: +t[1], mo: +t[2], d: +t[3], h: +t[4], mi: +t[5], text: body.수신시각 },
    본문: body.본문,
  };
  if (body.납품일기본 != null) {
    const d = typeof body.납품일기본 === "string" ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(body.납품일기본) : null;
    if (!d || !validYmd(+d[1], +d[2], +d[3])) throw bad("납품일기본");
    order.납품일기본 = body.납품일기본;
  }
  return order;
}

/** 그 유통사의 품목 사전·직전 주문으로 (한 번 호출 방식의) 프롬프트를 만든다. DB 에서 읽은 데이터도 migrate 로 다시 검증한다.
 *  돌려주는 값: { system, cached(품목 마스터 — 캐시되는 앞부분), user(주문마다 다른 글), schema } */
export function buildPrompt(order, workspaceData, sessionData) {
  const ws = Store.joinWorkspace(workspaceData, sessionData);
  const catalog = new ON.Catalog(ws.items, ws.clientAliases);
  return singlePrompt(order, Store.history(ws), catalog);
}

// AI 쪽 오류 이름 → 브라우저에 줄 상태 코드
const STATUS = { not_configured: 503, upstream_busy: 503, timeout: 504 };
function toHttp(e) {
  if (e instanceof HttpError) return e;
  const code = e && typeof e.code === "string" && /^[a-z_]{1,40}$/.test(e.code) ? e.code : "upstream_error";
  return new HttpError(STATUS[code] || 502, code);
}

/**
 * 주문 1건을 AI 로 구조화한다.
 *   db.beginCall(userId, limit, model) → { ok, call_id, used, limit, workspace, session } | { ok: false, reason: 'no_org' | 'daily_limit', used, limit }
 *   db.finishCall(callId, ok, inputTokens, outputTokens, errorCode, meta)     meta = { mode, tool_calls, tools, turns, duration_ms, 캐시 토큰 } — 주문 원문은 없다
 *   callModel(req) → anthropic-call.mjs 의 makeCallModel 이 만든 것(실패하면 code 가 붙은 오류나 HttpError 를 던진다)
 * 돌려주는 값: { lines, usage: { used, limit } }.  실패는 HttpError(status, code).
 */
export async function handleExtract({ body, userId, db, callModel, env = {}, now = () => Date.now() }) {
  if (!userId) throw new HttpError(401, "unauthorized");
  const order = parseRequest(body);
  const model = modelName(env);
  const begin = await db.beginCall(userId, dailyLimit(env), model);
  if (!begin || !begin.ok) {
    if (begin && begin.reason === "daily_limit") throw new HttpError(429, "daily_limit", { used: begin.used, limit: begin.limit });
    throw new HttpError(403, "no_org");
  }
  let stats = null;
  try {
    const ws = Store.joinWorkspace(begin.workspace, begin.session);
    const catalog = new ON.Catalog(ws.items, ws.clientAliases);
    const history = Store.history(ws);
    let ext;
    const local = await localResult(order, new ON.RuleExtractor(catalog, history));      // 사진만 있거나 지시문처럼 보이는 문장이 든 주문: 모델을 부르지 않는다
    if (local) { ext = local.ext; stats = { mode: "guard", turns: 0, tool_calls: 0, tools: {}, input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, duration_ms: 0 }; }
    else { const r = await readWithAi({ order, ws, catalog, history, model, callModel, env, now }); ext = r.ext; stats = r.stats; }
    await db.finishCall(begin.call_id, true, local ? null : stats.input_tokens, local ? null : stats.output_tokens, null, statsMeta(stats));
    return { lines: ext.lines, usage: { used: begin.used, limit: begin.limit } };
  } catch (e) {
    if (e instanceof AiError && e.stats) stats = e.stats;
    const err = toHttp(e);
    try { await db.finishCall(begin.call_id, false, stats ? stats.input_tokens : null, stats ? stats.output_tokens : null, err.code, statsMeta(stats)); } catch { /* 기록 실패가 응답을 막지 않게 */ }
    throw err;
  }
}

/** HttpError → 브라우저에 줄 응답 본문. 오류 이름과(상한이면) 사용량만 담는다. */
export function errorBody(e) {
  const code = e instanceof HttpError ? e.code : "server_error";
  const body = { error: code };
  if (code === "daily_limit") Object.assign(body, { used: e.extra.used, limit: e.extra.limit });
  return { status: e instanceof HttpError ? e.status : 500, body };
}
