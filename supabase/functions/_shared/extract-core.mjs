// AI 해석 서버 함수의 알맹이. 실행 환경(Deno Edge Function / Node 테스트)과 떨어져 있어서 가짜 DB·가짜 모델로 테스트한다.
//
// 지키는 것
//  * 브라우저는 프롬프트를 보내지 못한다. 받는 것은 주문 원문·거래처·수신시각·기본 납품일 네 가지뿐이고, 그 밖의 키가 있으면 거절한다.
//    프롬프트는 여기서 core.js 의 SYSTEM_PROMPT · llmPrompt · ORDER_SCHEMA 로 만든다(아무 프롬프트나 대신 실행해 주는 통로가 아니다).
//  * 품목 사전·직전 주문은 DB 에서 그 사용자의 유통사 것을 읽는다(브라우저가 보낸 것을 믿지 않는다). 읽은 값은 Store.migrate 를 거친다.
//  * 결과는 core.js 의 validateExtracted 로 검증해서 돌려준다.
//  * 유통사별 하루 호출 상한, 호출 기록(유통사·시각·토큰 수·성공 여부)은 DB 함수(ai_begin_call / ai_finish_call)가 맡는다.
//  * 오류 응답에는 오류 이름만 담는다. 키·업스트림 메시지·SQL 같은 내부 정보는 담지 않는다.
//
// core.js · store.js 는 web/ 의 것을 그대로 복사한 파일이다(scripts/sync-shared.mjs). 직접 고치지 말 것.
import "./core.js";
import "./store.js";

const ON = globalThis.OrderNote;
const Store = globalThis.OrderNoteStore;

export const DEFAULT_MODEL = "claude-haiku-5-5";
export const DEFAULT_DAILY_LIMIT = 500;
export const MAX_BODY_CHARS = 4000;      // core.js 의 llmPrompt 가 프롬프트에 넣는 주문 본문 길이와 같다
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

/** 그 유통사의 품목 사전·직전 주문으로 프롬프트를 만든다. DB 에서 읽은 데이터도 migrate 로 다시 검증한다. */
export function buildPrompt(order, workspaceData, sessionData) {
  const ws = Store.joinWorkspace(workspaceData, sessionData);
  const catalog = new ON.Catalog(ws.items, ws.clientAliases);
  return { system: ON.SYSTEM_PROMPT, user: ON.llmPrompt(order, Store.history(ws), catalog), schema: ON.ORDER_SCHEMA };
}

export function dailyLimit(env) {
  const n = Number.parseInt(env?.ORDERNOTE_DAILY_LIMIT ?? "", 10);
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_DAILY_LIMIT;
}

/**
 * 주문 1건을 AI 로 구조화한다.
 *   db.beginCall(userId, limit, model) → { ok, call_id, used, limit, workspace, session } | { ok: false, reason: 'no_org' | 'daily_limit', used, limit }
 *   db.finishCall(callId, ok, inputTokens, outputTokens, errorCode)
 *   callModel({ model, system, user, schema }) → { text, stopReason, usage: { input_tokens, output_tokens } }   (실패하면 HttpError 를 던진다)
 * 돌려주는 값: { lines, usage: { used, limit } }.  실패는 HttpError(status, code).
 */
export async function handleExtract({ body, userId, db, callModel, env = {} }) {
  if (!userId) throw new HttpError(401, "unauthorized");
  const order = parseRequest(body);
  const model = String(env.ORDERNOTE_MODEL || DEFAULT_MODEL).slice(0, 60);
  const begin = await db.beginCall(userId, dailyLimit(env), model);
  if (!begin || !begin.ok) {
    if (begin && begin.reason === "daily_limit") throw new HttpError(429, "daily_limit", { used: begin.used, limit: begin.limit });
    throw new HttpError(403, "no_org");
  }
  let usage = null;
  try {
    const prompt = buildPrompt(order, begin.workspace, begin.session);
    const res = await callModel({ model, ...prompt });
    usage = res.usage || null;
    if (res.stopReason === "refusal") throw new HttpError(502, "refused");
    if (res.stopReason === "max_tokens") throw new HttpError(502, "upstream_error", { why: "max_tokens" });
    let parsed;
    try { parsed = JSON.parse(res.text); } catch { throw new HttpError(502, "invalid_output"); }
    let out;
    try { out = ON.validateExtracted(parsed, order); } catch { throw new HttpError(502, "invalid_output"); }     // 납품일 범위는 그 주문의 날짜 기준(서버 시계가 아니라)
    await db.finishCall(begin.call_id, true, usage?.input_tokens ?? null, usage?.output_tokens ?? null, null);
    return { lines: out.lines, usage: { used: begin.used, limit: begin.limit } };
  } catch (e) {
    const err = e instanceof HttpError ? e : new HttpError(502, "upstream_error");
    try { await db.finishCall(begin.call_id, false, usage?.input_tokens ?? null, usage?.output_tokens ?? null, err.code); } catch { /* 기록 실패가 응답을 막지 않게 */ }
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
