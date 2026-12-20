// 이카운트 서버 함수(ecount)의 알맹이. 실행 환경(Deno Edge Function / Node 테스트)과 떨어져 있어서 가짜 DB·가짜 이카운트 서버로 테스트한다.
// 이카운트의 주소·필드 이름·응답 모양은 여기에 없다 — 전부 ./ecount-api.mjs(어댑터, 비공식 정보에 기댄 가정)에 있다.
//
// 하는 일 (요청의 action)
//   connect  연결 저장(대표만). 인증키는 여기서 암호화하고, DB 에는 암호문만 간다. 인증키는 어떤 응답에도 다시 나가지 않는다
//   test     연결 시험(대표만). 로그인까지만 해 본다. 전표를 만들지 않는다
//   preview  보내기 전 미리보기. 이카운트를 부르지 않는다. 보낼 것·이미 보낸 것·보낸 뒤 바뀐 것·받을 수 없는 것을 나눈다
//   send     보내기. preview 와 같은 계획으로, 아직 보내지 않은 줄만 보낸다
//
// 지키는 것
//  * 브라우저는 "어느 거래처에 어떤 품목을 몇 개"만 보낸다(납품일·거래처 이름·품목코드·수량·적요). 이카운트의 거래처코드·품목코드·창고코드는
//    DB 에서 읽은 그 유통사의 사전으로 서버가 찾는다 — 사전에 없는 거래처·품목, 이카운트 코드가 없는 것은 보내지 않는다.
//    줄은 화면의 엑셀과 같은 파일(./ecount.js = web/ecount.js)로 만든다.
//  * 유통사는 로그인 사용자 ID 로 DB 가 정한다. 그 유통사의 인증키로만 부른다.
//  * 같은 줄을 두 번 보내지 않는다. 같은 납품일·같은 거래처에 이미 보낸 줄(보내는 중·보냈는지 모르는 것 포함)은 빼고 보낸다.
//    보낸 줄이 지금 내용에 없으면(보낸 뒤 줄거나 바뀜) 그 거래처는 보내지 않고 사람에게 묻는다. "다시 보내기"를 고른 거래처만 전부 다시 보낸다.
//  * 응답을 못 받았으면 '보냈는지 알 수 없음'으로 적고 **다시 보내지 않는다.** 응답을 읽었지만 어느 전표가 만들어졌는지 분명하지 않을 때도 그렇다.
//    (전표가 두 번 생기는 것이 한 번 빠지는 것보다 나쁘다.) 다시 보내는 것은 "세션 만료"라고 분명히 거절당했을 때 한 번뿐이다.
//  * 호출 간격을 지키고(저장 10초 · 로그인·Zone 10분 — DB 가 센다), 로그인 결과를 다시 쓰고, 오류가 이어지면 멈춘다(DB 가 센다).
//  * 인증키·SESSION_ID 를 로그·응답에 남기지 않는다. 이카운트가 준 글은 그 두 값을 지운 뒤에만 내보낸다.
//
// core.js · store.js · ecount.js 는 web/ 의 것을 그대로 복사한 파일이다(scripts/sync-shared.mjs). 직접 고치지 말 것.
import "./core.js";
import "./store.js";
import "./ecount.js";
import { SPEC, call, loginRequest, readLogin, readSaveSale, readZone, saveSaleRequest, scrub, zoneRequest } from "./ecount-api.mjs";

const ON = globalThis.OrderNote;
const Store = globalThis.OrderNoteStore;
const Ecount = globalThis.OrderNoteEcount;

export const MAX_REQUEST_BYTES = 1_500_000;
export const MAX_SLIPS = 1000;                 // 미리보기 한 번에 받는 전표 수
export const MAX_LINES = 5000;                 // 미리보기 한 번에 받는 줄 수
export const MAX_SEND_LINES = SPEC.limits.maxLinesPerCall;   // 보내기 한 번(= 이카운트 저장 호출 한 번)에 나가는 줄 수
const MAX_DAYS_AWAY = 60;                      // 오늘에서 이보다 먼 납품일은 받지 않는다(잘못 들어온 날짜가 장부에 가지 않게)
const MIN_SECRET = 32;

export class EcountError extends Error {
  constructor(/** @type {number} */ status, /** @type {string} */ code, /** @type {Record<string, unknown>} */ extra) { super(code); this.name = "EcountError"; this.status = status; this.code = code; this.extra = extra || {}; }
}
const bad = (/** @type {string} */ why) => new EcountError(400, "invalid_input", { why });
const isObj = (/** @type {unknown} */ v) => !!v && typeof v === "object" && !Array.isArray(v);
const onlyKeys = (/** @type {any} */ o, /** @type {string[]} */ keys) => Object.keys(o).every((k) => keys.includes(k));
const num = (/** @type {unknown} */ v, /** @type {number} */ dflt, /** @type {number} */ min, /** @type {number} */ max) => { const n = Number(v); return v != null && v !== "" && Number.isFinite(n) ? Math.min(Math.max(n, min), max) : dflt; };

/** 환경변수에서 읽는 설정. 호출 간격은 비공식 정보라 고칠 수 있게 두되, 기본은 알려진 제한 그대로다. */
export function config(/** @type {Record<string, string | undefined>} */ env) {
  const secret = typeof env.ORDERNOTE_ECOUNT_SECRET === "string" && env.ORDERNOTE_ECOUNT_SECRET.length >= MIN_SECRET ? env.ORDERNOTE_ECOUNT_SECRET : "";
  return {
    secret,
    saveGapS: num(env.ORDERNOTE_ECOUNT_SAVE_GAP_S, SPEC.limits.saveGapS, 0, 3600),
    loginGapS: num(env.ORDERNOTE_ECOUNT_LOGIN_GAP_S, SPEC.limits.loginGapS, 0, 86400),
    timeoutMs: num(env.ORDERNOTE_ECOUNT_TIMEOUT_MS, 25000, 100, 120000),
    testBase: env.ORDERNOTE_ECOUNT_TEST_BASE_URL || null,      // 테스트 전용(가짜 이카운트 서버). 이 컴퓨터의 주소만 받는다 — ecount-api.mjs
  };
}

// ------------------------------------------------------------ 인증키·SESSION_ID 암호화
// AES-256-GCM. 키는 서버 비밀값(ORDERNOTE_ECOUNT_SECRET)에서 만든다. 암호문은 "v1.<iv>.<암호문>"(base64url).
// 유통사 번호와 쓰임새("key" | "session")를 함께 묶어 암호화한다 → 다른 유통사의 행에 옮겨 붙인 암호문은 풀리지 않는다.
const b64u = (/** @type {Uint8Array} */ bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64u = (/** @type {string} */ s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
const enc = new TextEncoder();
async function aesKey(/** @type {string} */ secret) {
  const raw = await crypto.subtle.digest("SHA-256", enc.encode(`ordernote-ecount-v1\u0000${secret}`));
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}
export async function encrypt(/** @type {string} */ secret, /** @type {string} */ orgId, /** @type {string} */ purpose, /** @type {string} */ plain) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: enc.encode(`${orgId}|${purpose}`) }, await aesKey(secret), enc.encode(plain));
  return `v1.${b64u(iv)}.${b64u(new Uint8Array(ct))}`;
}
/** 풀지 못하면(비밀값이 바뀌었거나, 다른 유통사의 암호문이거나, 손상됐으면) null. */
export async function decrypt(/** @type {string} */ secret, /** @type {string} */ orgId, /** @type {string} */ purpose, /** @type {unknown} */ cipher) {
  try {
    const m = /^v1\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/.exec(String(cipher || ""));
    if (!m) return null;
    const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64u(m[1]), additionalData: enc.encode(`${orgId}|${purpose}`) }, await aesKey(secret), unb64u(m[2]));
    return new TextDecoder().decode(pt);
  } catch { return null; }
}

// ------------------------------------------------------------ 요청 검증
/** 연결 저장 요청. 인증키는 바꿀 때만 온다(없으면 저장된 키를 그대로 둔다). */
export function parseConnect(/** @type {any} */ body) {
  if (!isObj(body) || !onlyKeys(body, ["action", "com_code", "user_id", "api_key", "env", "item_code_mode"])) throw bad("keys");
  const comCode = typeof body.com_code === "string" ? body.com_code.trim() : "";
  const userId = typeof body.user_id === "string" ? body.user_id.trim() : "";
  if (!/^[0-9A-Za-z_-]{1,20}$/.test(comCode)) throw bad("com_code");
  if (!userId || userId.length > 60 || /[\u0000-\u001f\u007f]/.test(userId)) throw bad("user_id");
  const env = body.env == null ? "test" : body.env;                     // 고르지 않으면 테스트 서버
  if (env !== "test" && env !== "prod") throw bad("env");
  const mode = body.item_code_mode == null ? "erp" : body.item_code_mode;
  if (mode !== "erp" && mode !== "item") throw bad("item_code_mode");
  let apiKey = null;
  if (body.api_key != null && body.api_key !== "") {
    if (typeof body.api_key !== "string") throw bad("api_key");
    apiKey = body.api_key.trim();
    if (apiKey.length < 8 || apiKey.length > 200 || /[\s\u0000-\u001f\u007f]/.test(apiKey)) throw bad("api_key");
  }
  return { comCode, userId, env, mode, apiKey };
}

const validDate = (/** @type {unknown} */ s) => typeof s === "string" && Store.validDate(s) === s;
const daysBetween = (/** @type {string} */ a, /** @type {string} */ b) => Math.round((Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / 86400000);
export const slipKey = (/** @type {{ date: string, client: string }} */ s) => `${s.date}|${s.client}`;

/**
 * 미리보기·보내기 요청의 모양을 검증한다. 받는 것: { slips: [{ date, client, lines: [{ code, qty, note }] }], resend: ["날짜|거래처", …] }
 * 그 밖의 키(이카운트 코드·단가·창고 같은 것)는 받지 않는다 — 코드는 서버가 사전에서 찾는다.
 */
export function parseSlips(/** @type {any} */ body) {
  if (!isObj(body) || !onlyKeys(body, ["action", "slips", "resend"])) throw bad("keys");
  if (!Array.isArray(body.slips) || body.slips.length < 1 || body.slips.length > MAX_SLIPS) throw bad("slips");
  const seen = new Set();
  let total = 0;
  const slips = body.slips.map((/** @type {any} */ s) => {
    if (!isObj(s) || !onlyKeys(s, ["date", "client", "lines"])) throw bad("slip");
    if (!validDate(s.date)) throw bad("date");
    const client = typeof s.client === "string" ? s.client : "";
    if (!client || client.length > 60 || client !== client.trim() || /[\u0000-\u001f\u007f]/.test(client)) throw bad("client");
    if (!Array.isArray(s.lines) || s.lines.length < 1 || s.lines.length > MAX_LINES) throw bad("lines");
    total += s.lines.length;
    if (total > MAX_LINES) throw bad("too_many_lines");
    const key = slipKey({ date: s.date, client });
    if (seen.has(key)) throw bad("duplicate_slip");
    seen.add(key);
    const lines = s.lines.map((/** @type {any} */ l) => {
      if (!isObj(l) || !onlyKeys(l, ["code", "qty", "note"])) throw bad("line");
      if (typeof l.code !== "string" || !l.code || l.code.length > 30) throw bad("code");
      if (typeof l.qty !== "number" || !Number.isFinite(l.qty) || l.qty <= 0 || l.qty > 1_000_000) throw bad("qty");
      if (l.note != null && typeof l.note !== "string") throw bad("note");
      if (typeof l.note === "string" && l.note.length > 1000) throw bad("note");
      return { code: l.code, qty: l.qty, note: ON.cleanText(l.note ?? "", Ecount.MAX_NOTE) };
    });
    return { date: s.date, client, lines };
  });
  const resend = new Set();
  if (body.resend != null) {
    if (!Array.isArray(body.resend) || body.resend.length > MAX_SLIPS) throw bad("resend");
    for (const k of body.resend) { if (typeof k !== "string" || k.length > 80) throw bad("resend"); resend.add(k); }
  }
  return { slips, resend };
}

// ------------------------------------------------------------ 계획: 무엇을 보내고 무엇을 보내지 않는가
const lineKey = (/** @type {{ code: string, qty: unknown }} */ l) => `${l.code}\u0000${l.qty}`;
function countLines(/** @type {{ code: string, qty: unknown }[]} */ lines) {
  const m = new Map();
  for (const l of lines) m.set(lineKey(l), (m.get(lineKey(l)) || 0) + 1);
  return m;
}

/**
 * 전표마다 할 일을 정한다. 이카운트를 부르지 않는다(미리보기와 보내기가 같은 계획을 쓴다).
 *   ws      그 유통사의 작업공간(DB 에서 읽어 Store.joinWorkspace 를 거친 것)
 *   mode    품목코드 쓰는 방법("erp" | "item")
 *   priors  같은 서버(test/prod)에 이미 보낸 전표 중 그 날짜들의 것: [{ id, date, client, status: sending | sent | unknown, lines: [{ code, qty }], slip_no, at, by }]
 *   slips   parseSlips 가 준 것(그 거래처·납품일의 **지금 내용 전체**)       resend  "다시 보내기"를 고른 "날짜|거래처"
 * 돌려주는 값: [{ date, client, status, reason, lines, send, kind, client_code, prior, missing }]
 *   status   new        처음 보낸다(전부)
 *            added      이미 보낸 줄에 더해 늘어난 줄만 보낸다
 *            forced     사람이 "다시 보내기"를 골랐다(전부 다시)
 *            sent       전부 이미 보냈다 → 보내지 않는다
 *            changed    보낸 줄이 지금 내용에 없다(보낸 뒤 줄거나 바뀜) → 보내지 않고 사람에게 묻는다
 *            rejected   받을 수 없다: reason = warehouse | unknown_client | client_code | unknown_item | item_code | date_range | too_many_lines
 *   send     이번에 보낼 줄: [{ code, qty, note }]        lines: 지금 내용의 줄 수
 */
export function plan(/** @type {{ ws: any, mode: string, priors: any[], slips: any[], resend: Set<string>, today: string }} */ { ws, mode, priors, slips, resend, today }) {
  const bySlip = new Map();
  for (const p of Array.isArray(priors) ? priors : []) {
    const k = slipKey(p);
    if (!bySlip.has(k)) bySlip.set(k, []);
    bySlip.get(k).push(p);
  }
  return slips.map((slip) => {
    const key = slipKey(slip);
    const before = bySlip.get(key) || [];
    const prior = before.length ? {
      count: before.length, at: before[before.length - 1].at || null, by: before[before.length - 1].by || "",
      slip_nos: before.map((p) => p.slip_no).filter(Boolean), unknown: before.filter((p) => p.status === "unknown").length,
      sending: before.filter((p) => p.status === "sending").length, unknown_ids: before.filter((p) => p.status === "unknown").map((p) => p.id),
    } : null;
    const out = { date: slip.date, client: slip.client, status: "rejected", reason: "", lines: slip.lines.length, send: [], kind: "new", client_code: "", prior, missing: [] };
    if (!validDate(today) || Math.abs(daysBetween(slip.date, today)) > MAX_DAYS_AWAY) return { ...out, reason: "date_range" };
    if (slip.lines.length > MAX_SEND_LINES) return { ...out, reason: "too_many_lines" };       // 한 전표가 저장 호출 한 번에 들어가지 않는다 → 엑셀로
    const built = Ecount.slipRows(ON, ws, slip, 1, { itemCodeMode: mode });       // 사전에 있는 거래처·품목인지, 이카운트 코드가 있는지
    if (built.error) return { ...out, reason: built.error, ...(built.code ? { code: built.code } : {}) };
    out.client_code = ws.clients[slip.client].ERP코드;
    // 수량은 서식에 들어가는 글자(ON.fmtNum)로 비교한다 — 보낸 기록(lines)에도 그 글자가 들어 있다
    const now = slip.lines.map((/** @type {any} */ l, /** @type {number} */ i) => ({ ...l, qtyText: built.lines[i].qty }));
    const keyOf = (/** @type {any} */ l) => lineKey({ code: l.code, qty: l.qtyText });
    if (resend.has(key)) return { ...out, status: "forced", kind: "forced", send: slip.lines };
    if (!before.length) return { ...out, status: "new", kind: "new", send: slip.lines };
    const sentCount = countLines(before.flatMap((p) => (Array.isArray(p.lines) ? p.lines : [])));
    const nowCount = countLines(now.map((l) => ({ code: l.code, qty: l.qtyText })));
    const missing = [];
    for (const [k, n] of sentCount) if ((nowCount.get(k) || 0) < n) { const [code, qty] = k.split("\u0000"); missing.push({ code, qty, count: n - (nowCount.get(k) || 0) }); }
    if (missing.length) return { ...out, status: "changed", reason: "changed_after_send", missing };
    const left = new Map(sentCount);
    const send = [];
    now.forEach((l, i) => { const k = keyOf(l); if ((left.get(k) || 0) > 0) left.set(k, left.get(k) - 1); else send.push(slip.lines[i]); });
    if (!send.length) return { ...out, status: "sent" };
    return { ...out, status: "added", kind: "added", send };
  });
}

const SENDABLE = new Set(["new", "added", "forced"]);
/** 화면에 주는 계획(보낼 줄의 내용은 빼고 줄 수만). */
function planView(/** @type {any[]} */ p) {
  return p.map((x) => ({
    date: x.date, client: x.client, status: x.status, reason: x.reason || null, lines: x.lines, send_lines: x.send.length,
    ...(x.code ? { code: x.code } : {}), ...(x.missing.length ? { missing: x.missing } : {}),
    prior: x.prior ? { count: x.prior.count, at: x.prior.at, by: x.prior.by, slip_nos: x.prior.slip_nos, unknown: x.prior.unknown, sending: x.prior.sending, unknown_ids: x.prior.unknown_ids } : null,
  }));
}

// ------------------------------------------------------------ 이카운트의 답을 전표별 결과로
/**
 * 저장 호출의 답(어댑터가 정리한 것)을 전표별 결과로 나눈다. 확실할 때만 '보냄'·'실패'로 적고, 분명하지 않으면 '알 수 없음'으로 적는다.
 *   slips: 보낸 전표들(보낸 순서대로) [{ rows: 줄 수 }]        r: readSaveSale 의 결과 또는 { kind: "no_response" }
 * 돌려주는 값: [{ status: sent | failed | unknown, slip_no, error, detail }]
 */
export function settle(/** @type {{ rows: number }[]} */ slips, /** @type {any} */ r) {
  const all = (/** @type {string} */ status, /** @type {string} */ error, /** @type {string} */ detail) => slips.map(() => ({ status, slip_no: null, error, detail: detail || "" }));
  if (r.kind === "no_response") return all("unknown", "no_response", "");
  if (r.kind === "unreadable") return all("unknown", "unreadable", "");
  if (r.kind === "rate_limited") return all("failed", "rate_limited", r.message);
  if (r.kind === "session") return all("failed", "session_expired", r.message);
  if (r.kind !== "ok") return all("failed", "rejected", r.message);
  const total = slips.reduce((n, s) => n + s.rows, 0);
  const perRow = r.details.length === total ? r.details : null;           // 줄마다 결과가 하나씩 왔을 때만 줄과 짝을 짓는다
  let at = 0;
  const groups = slips.map((s) => { const g = perRow ? perRow.slice(at, at + s.rows) : null; at += s.rows; return g; });
  const firstError = (/** @type {any[] | null} */ g) => (g ? (g.find((d) => !d.ok && d.message) || { message: "" }).message : "");
  // 전부 성공
  if (r.failCnt === 0 && r.successCnt > 0 && (!perRow || perRow.every((/** @type {any} */ d) => d.ok))) {
    const numbered = r.slipNos.length === slips.length;
    return slips.map((_, i) => ({ status: "sent", slip_no: numbered ? r.slipNos[i] : null, error: "", detail: numbered || !r.slipNos.length ? "" : `전표번호(묶음): ${r.slipNos.join(", ")}` }));
  }
  // 전부 실패(만들어진 전표가 없다)
  if (r.successCnt === 0 && r.slipNos.length === 0 && (!perRow || perRow.every((/** @type {any} */ d) => !d.ok))) {
    return slips.map((_, i) => ({ status: "failed", slip_no: null, error: "rejected", detail: firstError(groups[i]) }));
  }
  // 일부만 성공: 줄과 짝을 지을 수 없으면 어느 전표가 만들어졌는지 모른다
  if (!perRow) return all("unknown", "partial_unclear", "");
  const state = groups.map((g) => (g && g.every((d) => d.ok) ? "ok" : g && g.every((d) => !d.ok) ? "fail" : "mixed"));
  const okCount = state.filter((s) => s === "ok").length;
  const proven = r.slipNos.length === okCount;                              // 만들어진 전표번호의 수가 맞을 때만 '보냄'으로 믿는다
  let k = 0;
  return slips.map((_, i) => {
    if (state[i] === "ok") return proven ? { status: "sent", slip_no: r.slipNos[k++], error: "", detail: "" } : { status: "unknown", slip_no: null, error: "no_slip_no", detail: "" };
    if (state[i] === "fail") return { status: "failed", slip_no: null, error: "rejected", detail: firstError(groups[i]) };
    return { status: "unknown", slip_no: null, error: "partial", detail: firstError(groups[i]) };
  });
}

// ------------------------------------------------------------ 로그인(Zone 조회 → 로그인). 저장해 둔 결과가 있으면 다시 쓴다
/**
 * 돌려주는 값: { ok: true, sessionId, zone, apiKey, reused } | { ok: false, reason, wait_s, message }
 *   reason: halted · too_many_errors · not_configured · key_unreadable · wait(호출 간격) · zone_failed · login_failed · rate_limited · no_response
 */
async function ensureSession(/** @type {any} */ a) {
  const { ctx, db, fetchImpl, cfg, userId, isTest } = a;
  const conn = ctx.connection, org = ctx.org_id;
  if (conn.halted) return { ok: false, reason: "halted" };
  if (ctx.errors_last_hour >= ctx.max_errors_per_hour) return { ok: false, reason: "too_many_errors" };
  if (!cfg.secret) return { ok: false, reason: "not_configured" };
  const apiKey = await decrypt(cfg.secret, org, "key", conn.key_cipher);
  if (!apiKey) return { ok: false, reason: "key_unreadable" };
  if (!a.fresh && conn.zone && conn.session_cipher) {
    const sid = await decrypt(cfg.secret, org, "session", conn.session_cipher);
    if (sid) return { ok: true, sessionId: sid, zone: conn.zone, apiKey, reused: true };
  }
  const testPatch = (/** @type {string | null} */ err) => (isTest ? { test: true, ...(err ? { test_error: err } : {}) } : {});
  const failed = async (/** @type {string} */ kind, /** @type {any} */ resp, /** @type {any} */ read, /** @type {string} */ dflt) => {
    const reason = resp.kind === "no_response" ? "no_response" : read.kind === "rate_limited" ? "rate_limited" : dflt;
    await db.note(org, kind, false, reason, resp.http || null, resp.ms, testPatch(reason), userId, null);
    return { ok: false, reason, message: scrub(read.message, [apiKey]) };
  };
  let zone = conn.zone;
  if (!zone) {
    const c = await db.claim(org, "zone", cfg.loginGapS);
    if (!c.ok) return { ok: false, reason: c.reason, what: "zone", wait_s: c.wait_s };
    const resp = await call(fetchImpl, { ...zoneRequest({ env: conn.env, comCode: conn.com_code, testBase: cfg.testBase }), timeoutMs: cfg.timeoutMs });
    const z = resp.kind === "response" ? readZone(resp) : { kind: "no_response", message: "" };
    if (z.kind !== "ok") return failed("zone", resp, z, "zone_failed");
    zone = z.zone;
    await db.note(org, "zone", true, null, resp.http, resp.ms, { zone }, userId, null);
  }
  const c = await db.claim(org, "login", cfg.loginGapS);
  if (!c.ok) return { ok: false, reason: c.reason, what: "login", wait_s: c.wait_s };
  const resp = await call(fetchImpl, { ...loginRequest({ env: conn.env, zone, comCode: conn.com_code, userId: conn.user_id, apiKey, testBase: cfg.testBase }), timeoutMs: cfg.timeoutMs });
  const l = resp.kind === "response" ? readLogin(resp) : { kind: "no_response", message: "" };
  if (l.kind !== "ok") return failed("login", resp, l, "login_failed");
  await db.note(org, "login", true, null, resp.http, resp.ms, { session_cipher: await encrypt(cfg.secret, org, "session", l.sessionId), ...testPatch(null) }, userId, null);
  return { ok: true, sessionId: l.sessionId, zone, apiKey, reused: false };
}

// ------------------------------------------------------------ action 별 처리
const reply = (/** @type {number} */ status, /** @type {unknown} */ body) => ({ status, body });
const settingsOf = async (/** @type {any} */ db, /** @type {string} */ userId) => { const c = await db.context(userId, false, null); return c && c.ok ? c.settings : null; };

async function doConnect(/** @type {any} */ a) {
  const { body, userId, db, cfg } = a;
  const input = parseConnect(body);
  const ctx = await db.context(userId, false, null);
  if (!ctx || !ctx.ok) throw new EcountError(403, "no_org", {});
  if (ctx.role !== "owner") throw new EcountError(403, "owner_only", {});
  let cipher = null, tail = null;
  if (input.apiKey) {
    if (!cfg.secret) throw new EcountError(503, "not_configured", {});
    cipher = await encrypt(cfg.secret, ctx.org_id, "key", input.apiKey);
    tail = input.apiKey.slice(-4);
  } else if (!ctx.connection) throw new EcountError(400, "key_required", {});
  const r = await db.saveConnection({ userId, comCode: input.comCode, ecountUserId: input.userId, env: input.env, mode: input.mode, keyCipher: cipher, keyTail: tail });
  if (!r || !r.ok) throw new EcountError(r && r.reason === "owner_only" ? 403 : 400, (r && r.reason) || "invalid_input", {});
  return reply(200, { ok: true, settings: r.settings });
}

async function doTest(/** @type {any} */ a) {
  const { userId, db } = a;
  if (!isObj(a.body) || !onlyKeys(a.body, ["action"])) throw bad("keys");
  const ctx = await db.context(userId, false, null);
  if (!ctx || !ctx.ok) throw new EcountError(403, "no_org", {});
  if (ctx.role !== "owner") throw new EcountError(403, "owner_only", {});
  if (!ctx.connection) throw new EcountError(409, "not_connected", {});
  const s = await ensureSession({ ...a, ctx, isTest: true });
  if (s.ok && s.reused) await db.noteTest(ctx.org_id, true, null);
  const settings = await settingsOf(db, userId);
  // 돌려주는 것은 성공 여부와 사유뿐이다. SESSION_ID·Zone·인증키는 나가지 않는다
  return reply(200, s.ok ? { ok: true, reused: s.reused, settings } : { ok: false, reason: s.reason, what: s.what || null, wait_s: s.wait_s || null, message: s.message || "", settings });
}

/** 미리보기·보내기가 같이 쓰는 앞부분: 요청 검증 → DB 에서 그 유통사의 연결·사전·이미 보낸 전표 읽기 → 계획. */
async function prepare(/** @type {any} */ a, /** @type {{ slips: any[], resend: Set<string> }} */ input) {
  const ctx = await a.db.context(a.userId, true, [...new Set(input.slips.map((s) => s.date))]);
  if (!ctx || !ctx.ok) throw new EcountError(403, "no_org", {});
  if (!ctx.connection) throw new EcountError(409, "not_connected", {});
  const ws = Store.joinWorkspace(ctx.workspace, ctx.session);                // DB 에서 읽은 것도 migrate 로 다시 검증된다
  if (!ws.session.confirmedAt) throw new EcountError(409, "not_confirmed", {});   // 확정한 뒤에만 보낸다
  const p = plan({ ws, mode: ctx.connection.item_code_mode, priors: ctx.priors, slips: input.slips, resend: input.resend, today: ctx.today });
  return { ctx, ws, p };
}

async function doPreview(/** @type {any} */ a) {
  const { ctx, p } = await prepare(a, parseSlips(a.body));
  const send = p.filter((x) => SENDABLE.has(x.status));
  return reply(200, {
    ok: true, env: ctx.connection.env, slips: planView(p), settings: ctx.settings,
    totals: { send_slips: send.length, send_lines: send.reduce((n, x) => n + x.send.length, 0), sent: p.filter((x) => x.status === "sent").length,
      changed: p.filter((x) => x.status === "changed").length, rejected: p.filter((x) => x.status === "rejected").length },
  });
}

async function doSend(/** @type {any} */ a) {
  const { userId, db, fetchImpl, cfg, sleep } = a;
  const input = parseSlips(a.body);
  let prep = await prepare(a, input);
  const env = prep.ctx.connection.env;
  const notSent = (/** @type {any} */ extra) => reply(200, {
    ok: false, env, settings: prep.ctx.settings, sent: 0, failed: 0, unknown: 0, halted: !!prep.ctx.connection.halted, ...extra,
    results: planView(prep.p).map((x) => ({ ...x, status: SENDABLE.has(x.status) ? "not_sent" : x.status === "sent" ? "already_sent" : x.status })),
  });
  let todo = prep.p.filter((x) => SENDABLE.has(x.status));
  if (todo.reduce((n, x) => n + x.send.length, 0) > MAX_SEND_LINES) throw bad("too_many_lines");
  if (!todo.length) return notSent({ ok: true, nothing: true });

  // 로그인은 자리를 잡기 전에 끝낸다(로그인이 안 되면 '보내는 중' 행을 남기지 않는다)
  let session = await ensureSession({ ...a, ctx: prep.ctx, isTest: false });
  if (!session.ok) return notSent({ reason: session.reason, what: session.what || null, wait_s: session.wait_s || null, message: session.message || "" });

  // 자리 잡기: 계획을 세운 뒤 전송 기록이 바뀌었으면(stale) 다시 읽고 계획을 다시 세운다
  let begin = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    const dbSlips = todo.map((x) => {
      const built = Ecount.slipRows(ON, prep.ws, { date: x.date, client: x.client, lines: x.send }, 1, { itemCodeMode: prep.ctx.connection.item_code_mode });
      return { date: x.date, client: x.client, client_code: x.client_code, kind: x.kind, lines: built.lines };
    });
    begin = await db.beginSend(userId, prep.ctx.connection.seq, dbSlips, cfg.saveGapS, 120);
    if (begin.ok || begin.reason !== "stale") break;
    prep = await prepare(a, input);
    todo = prep.p.filter((x) => SENDABLE.has(x.status));
    if (!todo.length) return notSent({ ok: true, nothing: true });
  }
  if (!begin.ok) return notSent({ reason: begin.reason, what: begin.reason === "wait" ? "save" : null, wait_s: begin.wait_s || null });

  const org = prep.ctx.org_id;
  const built = todo.map((x, i) => Ecount.slipRows(ON, prep.ws, { date: x.date, client: x.client, lines: x.send }, i + 1, { itemCodeMode: prep.ctx.connection.item_code_mode }));
  const rows = built.flatMap((b) => b.rows);
  const sizes = built.map((b) => ({ rows: b.rows.length }));
  const post = async (/** @type {string} */ sid) => {
    const resp = await call(fetchImpl, { ...saveSaleRequest({ env, zone: session.zone, sessionId: sid, rows, testBase: cfg.testBase }), timeoutMs: cfg.timeoutMs });
    if (resp.kind !== "response") return { resp, read: { kind: "no_response", message: "" } };
    try { return { resp, read: readSaveSale(resp) }; }
    catch { return { resp, read: { kind: "unreadable", message: "" } }; }      // 읽다가 실패해도 "모른다"로 다룬다(실패로 단정하지 않는다)
  };
  let { resp, read } = await post(session.sessionId);
  const secrets = [session.apiKey, session.sessionId];
  if (read.kind === "session") {
    // 이카운트가 "세션 만료"라고 분명히 거절했다 = 전표는 만들어지지 않았다. 다시 로그인해서 **한 번만** 다시 보낸다.
    await db.note(org, "save", false, "session_expired", resp.http, resp.ms, { clear_session: true }, userId, begin.batch_id);
    await db.hold(org, begin.lease, 180);
    const again = await ensureSession({ ...a, ctx: { ...prep.ctx, connection: { ...prep.ctx.connection, session_cipher: null, zone: session.zone } }, isTest: false, fresh: true });
    if (!again.ok) {
      const results = sizes.map(() => ({ status: "failed", slip_no: null, error: "session_expired", detail: again.reason === "wait" ? `로그인은 ${again.wait_s}초 뒤에 다시 할 수 있습니다.` : (again.message || "") }));
      return finish(a, prep, todo, begin, results, null, { reason: again.reason, what: again.what || null, wait_s: again.wait_s || null });
    }
    session = again;
    secrets.push(again.sessionId);
    let claim = await db.claim(org, "save", cfg.saveGapS);                   // 저장 호출 간격을 지킨 뒤에 다시 보낸다
    if (!claim.ok && claim.reason === "wait" && claim.wait_s <= 60) { await sleep(claim.wait_s * 1000 + 200); await db.hold(org, begin.lease, 180); claim = await db.claim(org, "save", cfg.saveGapS); }
    if (!claim.ok) {
      const results = sizes.map(() => ({ status: "failed", slip_no: null, error: "session_expired", detail: "" }));
      return finish(a, prep, todo, begin, results, null, { reason: claim.reason, what: "save", wait_s: claim.wait_s || null });
    }
    ({ resp, read } = await post(again.sessionId));
  }
  const results = settle(sizes, read).map((r) => ({ ...r, detail: scrub(r.detail, secrets) }));
  const allSent = results.every((r) => r.status === "sent");
  const code = allSent ? null : read.kind === "ok" ? (results.some((r) => r.status === "sent") ? "partial" : "rejected") : read.kind === "session" ? "session_expired" : read.kind === "error" ? "rejected" : read.kind;
  return finish(a, prep, todo, begin, results, { ok: allSent, code, http: resp.http || null, ms: resp.ms, clear: read.kind === "session" }, {});
}

/** 결과를 적고(전표별 결과 → 호출 기록·연속 오류), 화면에 줄 답을 만든다. */
async function finish(/** @type {any} */ a, /** @type {any} */ prep, /** @type {any[]} */ todo, /** @type {any} */ begin, /** @type {any[]} */ results, /** @type {any} */ callInfo, /** @type {any} */ extra) {
  const { db, userId } = a;
  const org = prep.ctx.org_id;
  await db.finishSend(org, begin.batch_id, begin.lease, results.map((r, i) => ({ id: begin.ids[i], status: r.status, slip_no: r.slip_no, error: r.error || null, detail: r.detail || null })));
  let halted = false;
  if (callInfo) { const n = await db.note(org, "save", callInfo.ok, callInfo.code, callInfo.http, callInfo.ms, callInfo.clear ? { clear_session: true } : {}, userId, begin.batch_id); halted = !!(n && n.halted); }
  const byKey = new Map(todo.map((x, i) => [slipKey(x), { ...results[i], id: begin.ids[i] }]));
  const out = planView(prep.p).map((x) => {
    const r = byKey.get(slipKey(x));
    if (r) return { ...x, status: r.status, slip_no: r.slip_no, error: r.error || null, detail: r.detail || "", id: r.id };
    return { ...x, status: x.status === "sent" ? "already_sent" : x.status };
  });
  const countOf = (/** @type {string} */ s) => results.filter((r) => r.status === s).length;
  return reply(200, {
    ok: !extra.reason, env: prep.ctx.connection.env, results: out, sent: countOf("sent"), failed: countOf("failed"), unknown: countOf("unknown"),
    halted, settings: await settingsOf(db, userId), ...extra,
  });
}

/**
 * 알맹이가 쓰는 DB 함수 묶음. rpc(함수 이름, 인자) 는 서버 전용 역할(service_role)로 DB 함수를 부르고 결과를 돌려준다(실패하면 던진다).
 * Edge Function(index.ts)과 테스트(진짜 SQL)가 같은 묶음을 쓴다 — 어떤 DB 함수를 어떤 인자로 부르는지가 한 곳에 있다.
 */
export function ecountDb(/** @type {(fn: string, args: Record<string, unknown>) => Promise<any>} */ rpc) {
  return {
    context: (/** @type {string} */ userId, /** @type {boolean} */ withData, /** @type {string[] | null} */ dates) => rpc("ecount_context", { p_user: userId, p_with_data: !!withData, p_dates: dates || [] }),
    saveConnection: (/** @type {any} */ c) => rpc("ecount_save_connection", { p_user: c.userId, p_com_code: c.comCode, p_user_id: c.ecountUserId, p_env: c.env, p_item_code_mode: c.mode, p_key_cipher: c.keyCipher, p_key_tail: c.keyTail }),
    claim: (/** @type {string} */ org, /** @type {string} */ kind, /** @type {number} */ gapS) => rpc("ecount_claim_call", { p_org: org, p_kind: kind, p_gap_seconds: Math.ceil(gapS) }),
    note: (/** @type {string} */ org, /** @type {string} */ kind, /** @type {boolean} */ ok, /** @type {string | null} */ error, /** @type {number | null} */ http, /** @type {number | null} */ ms, /** @type {unknown} */ patch, /** @type {string | null} */ userId, /** @type {string | null} */ batch) =>
      rpc("ecount_note_call", { p_org: org, p_kind: kind, p_ok: ok, p_error: error, p_http: http, p_ms: ms == null ? null : Math.round(ms), p_patch: patch || {}, p_user: userId, p_batch: batch }),
    noteTest: (/** @type {string} */ org, /** @type {boolean} */ ok, /** @type {string | null} */ error) => rpc("ecount_note_test", { p_org: org, p_ok: ok, p_error: error }),
    beginSend: (/** @type {string} */ userId, /** @type {number} */ seq, /** @type {unknown[]} */ slips, /** @type {number} */ gapS, /** @type {number} */ leaseS) =>
      rpc("ecount_begin_send", { p_user: userId, p_seq: seq, p_slips: slips, p_gap_seconds: Math.ceil(gapS), p_lease_seconds: leaseS }),
    hold: (/** @type {string} */ org, /** @type {string} */ lease, /** @type {number} */ seconds) => rpc("ecount_hold", { p_org: org, p_lease: lease, p_seconds: seconds }),
    finishSend: (/** @type {string} */ org, /** @type {string} */ batch, /** @type {string} */ lease, /** @type {unknown[]} */ results) => rpc("ecount_finish_send", { p_org: org, p_batch: batch, p_lease: lease, p_results: results }),
  };
}

/**
 * 서버 함수의 입구. 돌려주는 값: { status, body } — body 에는 인증키·SESSION_ID 가 들어가지 않는다.
 *   db        DB 함수 묶음(Edge Function 에서는 서버 전용 클라이언트의 rpc, 테스트에서는 진짜 SQL 또는 가짜)
 *   fetchImpl 이카운트를 부르는 fetch        env 환경변수        sleep(ms)        log(오류 이름)
 */
export async function handleEcount(/** @type {{ body: any, userId: string | null | undefined, db: any, fetchImpl: any, env: Record<string, string | undefined>, sleep?: (ms: number) => Promise<unknown>, log?: (code: string) => void }} */ args) {
  const log = args.log || ((/** @type {string} */ _code) => {});
  try {
    if (!args.userId) throw new EcountError(401, "unauthorized", {});
    if (!isObj(args.body)) throw bad("body");
    const a = { ...args, cfg: config(args.env || {}), sleep: args.sleep || ((/** @type {number} */ ms) => new Promise((r) => setTimeout(r, ms))) };
    switch (args.body.action) {
      case "connect": return await doConnect(a);
      case "test": return await doTest(a);
      case "preview": return await doPreview(a);
      case "send": return await doSend(a);
      default: throw bad("action");
    }
  } catch (e) {
    if (e instanceof EcountError) return reply(e.status, { error: e.code });
    log(e && typeof e === "object" && "code" in e && typeof e.code === "string" ? e.code : "server_error");     // 내용은 남기지 않는다(오류 이름만)
    return reply(500, { error: "server_error" });
  }
}
