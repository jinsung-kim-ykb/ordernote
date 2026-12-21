// 알림톡 서버 함수(notify)의 알맹이 — 확정한 주문의 확인서를 식당에 알림톡으로 보낸다(5단계).
// 실행 환경(Deno Edge Function / Node 테스트)과 떨어져 있어서 가짜 DB·가짜 발송 서버로 테스트한다.
// 솔라피의 주소·필드 이름·인증·응답 읽기는 여기에 없다 — 전부 ./solapi-api.mjs(어댑터)에 있다.
//
// 하는 일 (요청의 action)
//   connect  연결 저장(대표만). API Key·Secret 은 여기서 암호화하고, DB 에는 암호문만 간다. 어떤 응답에도 다시 나가지 않는다
//   test     시험 발송(대표만, 하루 횟수 제한). 대표가 넣은 번호 한 곳으로, 서버가 정한 시험 문구를 보낸다. **실제로 1건이 나간다**
//   preview  보내기 전 미리보기. 솔라피를 부르지 않는다. 거래처별로 식당이 받을 글·빠지는 거래처·이미 보낸 거래처·예상 요금을 준다
//   send     보내기. preview 와 같은 계획으로, 사람이 미리보기에서 본 것과 같은 글만 보낸다
//
// 지키는 것
//  * 브라우저는 "어느 날 확정분의 어느 거래처"만 고른다(납품일·거래처 이름). **글과 번호는 서버가 DB 에 저장된 데이터에서 직접 가져온다**:
//    글은 저장된 오늘 작업을 화면과 같은 코드(./confirm.js → core.js 의 confirmations)로 다시 읽어 만들고, 번호는 저장된 거래처의 휴대폰 번호를 쓴다.
//    요청에 번호나 글을 넣을 자리가 없다(모르는 키가 오면 거절). 시험 발송만 대표가 번호를 넣고, 그 글은 서버가 정한 고정 문구다.
//  * 유통사는 로그인 사용자 ID 로 DB 가 정한다. 그 유통사의 채널·템플릿·키로만 보낸다.
//  * 확정한 줄만 보낸다. 확정한 뒤에 들어온 줄은 다시 확정한 뒤에 "추가분" 확인서로 따로 나간다.
//  * 같은 확인서를 두 번 보내지 않는다: 보낸 확인서의 지문(유통사·거래처·납품일·글)과 그때의 주문 줄을 적어 두고, 이미 보낸 것은 뺀다.
//    보낸 뒤 내용이 바뀌었으면 보내지 않고 사람에게 묻는다. "다시 보내기"를 고른 거래처만 전부 다시 보낸다.
//  * **접수와 도착은 다르다.** 솔라피가 접수하면 'accepted'(접수됨 — 도착 미확인)로 적는다. 도착 결과를 받는 방법은 확인하지 못해 만들지 않았다.
//  * 응답을 못 받았거나 확실히 읽을 수 없으면 '보냈는지 알 수 없음'으로 적고 **다시 보내지 않는다.** 그 뒤의 것은 부르지 않고 멈춘다.
//  * 한 번에 한 건씩 보내고, 한 건의 결과를 받을 때마다 바로 적는다(중간에 끊겨도 받은 결과는 남는다).
//  * 문자 대체 발송은 하지 않는다(어댑터가 disableSms: true 를 항상 넣는다). 하루 상한은 DB 가 센다.
//  * API Key·Secret 을 로그·응답에 남기지 않는다. 전화번호는 응답에는 가려서(010-****-5678), 로그에는 끝 4자리만 남긴다.
//
// core.js · store.js · kakao.js · confirm.js 는 web/ 의 것을 그대로 복사한 파일이다(scripts/sync-shared.mjs). 직접 고치지 말 것.
import "./core.js";
import "./store.js";
import "./kakao.js";
import "./confirm.js";
import { SPEC, authHeader, call, maskPhone, phoneTail, readSend, scrub, sendRequest } from "./solapi-api.mjs";

const ON = globalThis.OrderNote;
const Store = globalThis.OrderNoteStore;
const Kakao = globalThis.OrderNoteKakao;
const Confirm = globalThis.OrderNoteConfirm;

export const MAX_REQUEST_BYTES = 200_000;
export const MAX_CLIENTS = 500;                // 미리보기 한 번에 받는 거래처 수
export const MAX_SEND_MESSAGES = 20;           // 보내기 한 번에 나가는 알림톡 수(화면이 이만큼씩 나눠 이어서 보낸다)
export const MAX_PARTS = 9;                    // 긴 확인서 하나를 나눠 보내는 최대 건수
export const MAX_VARIABLES = 10;
export const CHAR_LIMIT = SPEC.maxChars - SPEC.charMargin;       // 알림톡 한 건의 글자 수 상한(여유를 뺀 것)
const PART_MARK = 6;                           // "(1/9)\n" 의 길이
const MIN_SECRET = 32;
/** 템플릿 변수에 넣을 수 있는 값의 종류. */
export const VALUE_KINDS = ["text", "body", "distributor", "client", "date", "count", "kind"];
//   text         확인서 전체(복사해서 보내는 글과 같다. "추가분"이면 둘째 줄에 추가분 안내가 들어간다)
//   body         확인서에서 머리줄("[유통사] 주문 확인")을 뺀 나머지
//   distributor  유통사 이름        client  거래처 이름        date  납품일 표기("12/22", 둘이면 "12/22·12/23")
//   count        확인된 품목 수      kind    "주문" 또는 "추가 주문"
const SPLITTABLE = new Set(["text", "body"]);

export class NotifyError extends Error {
  constructor(/** @type {number} */ status, /** @type {string} */ code, /** @type {Record<string, unknown>} */ extra) { super(code); this.name = "NotifyError"; this.status = status; this.code = code; this.extra = extra || {}; }
}
const bad = (/** @type {string} */ why) => new NotifyError(400, "invalid_input", { why });
const isObj = (/** @type {unknown} */ v) => !!v && typeof v === "object" && !Array.isArray(v);
const onlyKeys = (/** @type {any} */ o, /** @type {string[]} */ keys) => Object.keys(o).every((k) => keys.includes(k));
const num = (/** @type {unknown} */ v, /** @type {number} */ dflt, /** @type {number} */ min, /** @type {number} */ max) => { const n = Number(v); return v != null && v !== "" && Number.isFinite(n) ? Math.min(Math.max(n, min), max) : dflt; };
const CTRL = /[\u0000-\u001f\u007f]/;

/** 환경변수에서 읽는 설정. */
export function config(/** @type {Record<string, string | undefined>} */ env) {
  const secret = typeof env.ORDERNOTE_NOTIFY_SECRET === "string" && env.ORDERNOTE_NOTIFY_SECRET.length >= MIN_SECRET ? env.ORDERNOTE_NOTIFY_SECRET : "";
  return {
    secret,
    timeoutMs: num(env.ORDERNOTE_NOTIFY_TIMEOUT_MS, 15000, 100, 60000),
    unitPrice: num(env.ORDERNOTE_NOTIFY_UNIT_PRICE, SPEC.unitPriceWon, 0, 1000),       // 화면의 "예상 요금"에만 쓴다
    testBase: env.ORDERNOTE_NOTIFY_TEST_BASE_URL || null,        // 테스트 전용(가짜 발송 서버). 이 컴퓨터의 주소만 받는다 — solapi-api.mjs
  };
}

// ------------------------------------------------------------ API Key · Secret 암호화
// 이카운트 인증키(4단계)와 같은 방식이다: AES-256-GCM, 키는 서버 비밀값에서 만들고, 암호문은 "v1.<iv>.<암호문>"(base64url).
// 서버 비밀값은 이카운트 것과 **다른 이름**(ORDERNOTE_NOTIFY_SECRET)이다 — 한쪽 값을 바꿔도 다른 쪽에 저장된 것이 깨지지 않는다.
// 유통사 번호와 쓰임새("key" | "secret")를 함께 묶어 암호화한다 → 다른 유통사의 행에 옮겨 붙인 암호문은 풀리지 않는다.
const b64u = (/** @type {Uint8Array} */ bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64u = (/** @type {string} */ s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
const enc = new TextEncoder();
async function aesKey(/** @type {string} */ secret) {
  const raw = await crypto.subtle.digest("SHA-256", enc.encode(`ordernote-notify-v1\u0000${secret}`));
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
export async function sha256Hex(/** @type {string} */ text) {
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(text)))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// ------------------------------------------------------------ 템플릿
const VAR_RE = /#\{([^{}]*)\}/g;
/** 템플릿 본문에 든 변수 이름들(나온 순서대로, 한 번씩). */
export function templateVars(/** @type {string} */ text) {
  const out = [];
  for (const m of String(text ?? "").matchAll(VAR_RE)) if (!out.includes(m[1])) out.push(m[1]);
  return out;
}
/** 템플릿에 값을 채운다(한 번만 훑는다 — 값 안에 "#{…}" 가 있어도 다시 바꾸지 않는다). 식당이 받게 될 글이다. */
export function render(/** @type {string} */ templateText, /** @type {Record<string, string>} */ values) {
  return String(templateText).replace(VAR_RE, (_all, name) => (Object.prototype.hasOwnProperty.call(values, name) ? values[name] : ""));
}

/** 긴 글을 room 글자 이하의 조각으로 나눈다. 줄 사이, 그다음 ", " 사이에서 끊고, 그래도 긴 한 덩어리만 글자 수로 자른다. */
export function splitText(/** @type {string} */ value, /** @type {number} */ room) {
  /** @type {{ sep: string, tok: string }[]} */
  const units = [];
  String(value).split("\n").forEach((line, li) => line.split(", ").forEach((tok, ti) => units.push({ sep: ti ? ", " : li ? "\n" : "", tok })));
  const chunks = [];
  let cur = "";
  for (const u of units) {
    let tok = u.tok, sep = u.sep;
    for (;;) {
      const add = cur ? sep + tok : tok;
      if (cur.length + add.length <= room) { cur += add; break; }
      if (cur) { chunks.push(cur); cur = ""; continue; }               // 다음 조각으로 넘긴다(끊긴 자리의 구분 글자는 뺀다)
      chunks.push(tok.slice(0, room)); tok = tok.slice(room); sep = "";   // 한 덩어리가 조각보다 길다: 글자 수로 자른다
      if (!tok) break;
    }
  }
  if (cur) chunks.push(cur);
  return chunks;
}

/**
 * 확인서 하나를 알림톡(들)로 만든다.
 *   conn    { template_text, variables: { 변수 이름: 값의 종류 } }
 *   values  { text, distributor, client, date, count, kind } — 값의 종류별 내용(body 는 text 에서 머리줄을 뺀 것)
 * 돌려주는 값: { messages: [{ variables: { 이름: 값 }, body: 식당이 받는 글, part, parts }] } 또는 { error: "too_long" }
 * 길이 제한을 넘으면 확인서 전체(text)나 내용(body)이 든 변수를 나눠 여러 건으로 만든다 — 조각 앞에 "(1/2)" 를 붙인다. 나눌 변수가 없으면 too_long.
 */
export function compose(/** @type {{ template_text: string, variables: Record<string, string> }} */ conn, /** @type {Record<string, string>} */ values) {
  const all = { ...values, body: values.text.includes("\n") ? values.text.slice(values.text.indexOf("\n") + 1) : values.text };
  /** @type {Record<string, string>} */
  const base = {};
  for (const [name, kind] of Object.entries(conn.variables || {})) base[name] = String(all[kind] ?? "");
  const one = render(conn.template_text, base);
  if (one.length <= CHAR_LIMIT) return { messages: [{ variables: base, body: one, part: 1, parts: 1 }] };
  const split = Object.entries(conn.variables || {}).filter(([, kind]) => SPLITTABLE.has(kind)).map(([name]) => name);
  if (split.length !== 1) return { error: "too_long" };
  const room = CHAR_LIMIT - render(conn.template_text, { ...base, [split[0]]: "" }).length - PART_MARK;
  if (room < 40) return { error: "too_long" };
  const chunks = splitText(base[split[0]], room);
  if (chunks.length < 2 || chunks.length > MAX_PARTS) return { error: "too_long" };
  return { messages: chunks.map((c, i) => { const variables = { ...base, [split[0]]: `(${i + 1}/${chunks.length})\n${c}` }; return { variables, body: render(conn.template_text, variables), part: i + 1, parts: chunks.length }; }) };
}

// ------------------------------------------------------------ 요청 검증
/** 연결 저장 요청. API Key 와 Secret 은 바꿀 때만 온다(둘이 같이. 없으면 저장된 것을 그대로 둔다). */
export function parseConnect(/** @type {any} */ body) {
  if (!isObj(body) || !onlyKeys(body, ["action", "api_key", "api_secret", "pf_id", "template_id", "sender", "template_text", "variables", "daily_limit"])) throw bad("keys");
  const id = (/** @type {unknown} */ v, /** @type {string} */ why) => { const s = typeof v === "string" ? v.trim() : ""; if (!s || s.length > 100 || /\s/.test(s) || CTRL.test(s)) throw bad(why); return s; };
  const pfId = id(body.pf_id, "pf_id"), templateId = id(body.template_id, "template_id");
  let sender = "";
  if (body.sender != null && body.sender !== "") {
    if (typeof body.sender !== "string" || /[^\d\s-]/.test(body.sender)) throw bad("sender");
    sender = body.sender.replace(/\D/g, "");
    if (sender.length < 8 || sender.length > 15) throw bad("sender");
  }
  if (typeof body.template_text !== "string") throw bad("template_text");
  const templateText = body.template_text.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, "").trim();
  if (!templateText || templateText.length > 1000) throw bad("template_text");
  const names = templateVars(templateText);
  if (!names.length || names.length > MAX_VARIABLES) throw bad("template_variables");
  if (names.some((n) => !n.trim() || n !== n.trim() || n.length > 20 || CTRL.test(n))) throw bad("template_variables");
  if (!isObj(body.variables)) throw bad("variables");
  const keys = Object.keys(body.variables);
  if (keys.length !== names.length || names.some((n) => !Object.prototype.hasOwnProperty.call(body.variables, n))) throw bad("variables");     // 템플릿의 변수마다 하나씩, 빠짐없이
  /** @type {Record<string, string>} */
  const variables = {};
  for (const n of names) { if (!VALUE_KINDS.includes(body.variables[n])) throw bad("variables"); variables[n] = body.variables[n]; }
  let dailyLimit = 500;
  if (body.daily_limit != null && body.daily_limit !== "") {
    if (typeof body.daily_limit !== "number" || !Number.isInteger(body.daily_limit) || body.daily_limit < 1 || body.daily_limit > 10000) throw bad("daily_limit");
    dailyLimit = body.daily_limit;
  }
  const cred = (/** @type {unknown} */ v, /** @type {string} */ why, /** @type {number} */ max) => {
    if (v == null || v === "") return null;
    if (typeof v !== "string") throw bad(why);
    const s = v.trim();
    if (s.length < 8 || s.length > max || /\s/.test(s) || CTRL.test(s) || /[,=]/.test(s)) throw bad(why);       // 인증 헤더를 깨는 글자(, =)는 받지 않는다
    return s;
  };
  const apiKey = cred(body.api_key, "api_key", 100), apiSecret = cred(body.api_secret, "api_secret", 200);
  if (!apiKey !== !apiSecret) throw bad("key_pair");
  return { pfId, templateId, sender, templateText, variables, dailyLimit, apiKey, apiSecret };
}

const validDate = (/** @type {unknown} */ s) => typeof s === "string" && Store.validDate(s) === s;
/**
 * 미리보기·보내기 요청의 모양을 검증한다. 받는 것: { date, clients: [거래처 이름 …], resend: [거래처 이름 …], seen: { 거래처 이름: 미리보기의 표 } }
 * **번호·글·템플릿을 받는 키는 없다** — 그런 키가 오면 요청 전체를 거절한다.
 */
export function parsePick(/** @type {any} */ body, /** @type {boolean} */ sending) {
  if (!isObj(body) || !onlyKeys(body, ["action", "date", "clients", "resend", "seen"])) throw bad("keys");
  if (!validDate(body.date)) throw bad("date");
  const names = (/** @type {unknown} */ v, /** @type {string} */ why) => {
    if (!Array.isArray(v) || v.length > MAX_CLIENTS) throw bad(why);
    const out = [];
    for (const n of v) {
      if (typeof n !== "string" || !n || n.length > 60 || n !== n.trim() || CTRL.test(n) || out.includes(n)) throw bad(why);
      out.push(n);
    }
    return out;
  };
  const clients = body.clients == null ? null : names(body.clients, "clients");
  if (sending && (!clients || !clients.length)) throw bad("clients");
  const resend = new Set(body.resend == null ? [] : names(body.resend, "resend"));
  /** @type {Record<string, string>} */
  const seen = {};
  if (body.seen != null) {
    if (!isObj(body.seen) || Object.keys(body.seen).length > MAX_CLIENTS) throw bad("seen");
    for (const [k, v] of Object.entries(body.seen)) { if (typeof v !== "string" || !/^[0-9a-f]{64}$/.test(v)) throw bad("seen"); seen[k] = v; }
  }
  if (sending && !Object.keys(seen).length) throw bad("seen");
  return { date: body.date, clients, resend, seen };
}

// ------------------------------------------------------------ 계획: 누구에게 무엇을 보내고 무엇을 보내지 않는가
const SENDABLE = new Set(["new", "added", "forced"]);
const KIND_OF = { new: "full", added: "added", forced: "forced" };
const LABEL_OF = { full: "주문", forced: "주문", added: "추가 주문" };

/**
 * 거래처마다 할 일을 정한다. 솔라피를 부르지 않는다(미리보기와 보내기가 같은 계획을 쓴다).
 * 돌려주는 값: [{ client, status, reason, kind, phone, messages: [{ body, variables, part, parts, fingerprint }], basis, lines, unconfirmed, copy_hash, token, prior, missing }]
 *   status  new · added · forced       보낸다
 *           sent · changed · partial   보내지 않는다(web/confirm.js 의 planClient)
 *           rejected                   보낼 수 없다: reason = no_order(그 날 확정분에 없는 거래처) | unconfirmed(확정한 줄이 없다) | no_phone | no_text | too_long
 */
export async function plan(/** @type {{ orgId: string, ws: any, resolved: any[], conn: any, priors: any[], date: string, clients: string[] | null, resend: Set<string> }} */ a) {
  const groups = Confirm.clientRows(ON, a.ws, a.resolved);
  const targets = a.clients || [...groups.keys()].sort((x, y) => x.localeCompare(y, "ko"));
  const priorsOf = new Map();
  for (const p of Array.isArray(a.priors) ? a.priors : []) { if (!priorsOf.has(p.client)) priorsOf.set(p.client, []); priorsOf.get(p.client).push(p); }
  const name = ON.cleanText(a.ws.settings.유통사명, 40).trim();
  const out = [];
  for (const client of targets) {
    const g = groups.get(client);
    /** @type {any} */
    const row = { client, status: "rejected", reason: "", kind: null, phone: "", messages: [], basis: {}, lines: g ? g.rows.length : 0, unconfirmed: g ? g.unconfirmed : 0, copy_hash: null, token: null, prior: null, missing: 0 };
    if (!g) { out.push({ ...row, reason: "no_order" }); continue; }
    if (!g.rows.length) { out.push({ ...row, reason: "unconfirmed" }); continue; }
    const full = Confirm.confirmationFor(ON, a.ws, g.rows, client);            // 복사해서 보내는 것과 같은 글
    if (!full) { out.push({ ...row, reason: "no_text" }); continue; }
    row.copy_hash = ON.hashText(full.text);
    const c = Object.prototype.hasOwnProperty.call(a.ws.clients, client) ? a.ws.clients[client] : null;
    row.phone = Store.normalizePhone(c && c.휴대폰);                           // DB 에 저장된 거래처의 번호. 요청에서 받지 않는다
    const p = Confirm.planClient({ basis: g.basis, priors: priorsOf.get(client) || [], forced: a.resend.has(client) });
    row.prior = p.prior; row.missing = p.missing;
    if (!row.phone) { out.push({ ...row, reason: "no_phone" }); continue; }
    if (!SENDABLE.has(p.status)) { out.push({ ...row, status: p.status }); continue; }
    // 보낼 글: 처음·다시 보내기는 전체, 추가분은 늘어난 줄만(머리줄 다음에 추가분 안내 한 줄)
    let rows = g.rows, text = full.text, basis = g.basis;
    if (p.status === "added") {
      const keys = new Set(p.keys);
      rows = g.rows.filter((r) => keys.has(r.key));
      const part = Confirm.confirmationFor(ON, a.ws, rows, client);
      if (!part) { out.push({ ...row, reason: "no_text" }); continue; }
      text = Confirm.addedText(part.text);
      basis = Object.fromEntries(p.keys.map((k) => [k, g.basis[k]]));
    }
    const kind = KIND_OF[p.status];
    const made = compose(a.conn, { text, distributor: name, client, date: Confirm.whenText(rows), count: String(Confirm.itemCount(rows)), kind: LABEL_OF[kind] });
    if (made.error) { out.push({ ...row, reason: made.error }); continue; }
    const messages = [];
    for (const m of made.messages) messages.push({ ...m, fingerprint: await sha256Hex(JSON.stringify([1, a.orgId, client, a.date, m.body])) });
    // 미리보기의 표: 종류·받는 번호·글이 하나라도 달라지면 달라진다 → 사람이 본 것과 다른 것은 나가지 않는다
    out.push({ ...row, status: p.status, kind, basis, messages, token: await sha256Hex(JSON.stringify([kind, row.phone, ...messages.map((m) => m.fingerprint)])) });
  }
  return out;
}

/** 화면에 주는 계획. 번호는 가려서, 글은 식당이 받게 될 그대로. */
function planView(/** @type {any[]} */ p) {
  return p.map((x) => ({
    client: x.client, status: x.status, reason: x.reason || null, kind: x.kind, phone: maskPhone(x.phone), lines: x.lines, unconfirmed: x.unconfirmed,
    messages: x.messages.map((/** @type {any} */ m) => ({ part: m.part, parts: m.parts, chars: m.body.length, text: m.body })),
    copy_hash: x.copy_hash, token: x.token, ...(x.missing ? { missing: x.missing } : {}),
    prior: x.prior ? { count: x.prior.count, at: x.prior.at, by: x.prior.by, unknown: x.prior.unknown, sending: x.prior.sending, unknown_ids: x.prior.unknown_ids } : null,
  }));
}

// ------------------------------------------------------------ action 별 처리
const reply = (/** @type {number} */ status, /** @type {unknown} */ body) => ({ status, body });
const settingsOf = async (/** @type {any} */ db, /** @type {string} */ userId) => { const c = await db.context(userId, false, null); return c && c.ok ? c.settings : null; };

async function doConnect(/** @type {any} */ a) {
  const { body, userId, db, cfg } = a;
  const input = parseConnect(body);
  const ctx = await db.context(userId, false, null);
  if (!ctx || !ctx.ok) throw new NotifyError(403, "no_org", {});
  if (ctx.role !== "owner") throw new NotifyError(403, "owner_only", {});
  let keyCipher = null, secretCipher = null, tail = null;
  if (input.apiKey && input.apiSecret) {
    if (!cfg.secret) throw new NotifyError(503, "not_configured", {});
    keyCipher = await encrypt(cfg.secret, ctx.org_id, "key", input.apiKey);
    secretCipher = await encrypt(cfg.secret, ctx.org_id, "secret", input.apiSecret);
    tail = input.apiKey.slice(-4);
  } else if (!ctx.connection) throw new NotifyError(400, "key_required", {});
  const r = await db.saveConnection({ userId, pfId: input.pfId, templateId: input.templateId, sender: input.sender, templateText: input.templateText, variables: input.variables,
    dailyLimit: input.dailyLimit, keyCipher, keyTail: tail, secretCipher });
  if (!r || !r.ok) throw new NotifyError(r && r.reason === "owner_only" ? 403 : 400, (r && r.reason) || "invalid_input", {});
  return reply(200, { ok: true, settings: r.settings });
}

/** 저장된 키를 푼다. 돌려주는 값: { ok: true, apiKey, apiSecret } | { ok: false, reason } */
async function credentials(/** @type {any} */ ctx, /** @type {any} */ cfg) {
  if (!cfg.secret) return { ok: false, reason: "not_configured" };
  const apiKey = await decrypt(cfg.secret, ctx.org_id, "key", ctx.connection.key_cipher);
  const apiSecret = await decrypt(cfg.secret, ctx.org_id, "secret", ctx.connection.secret_cipher);
  if (!apiKey || !apiSecret) return { ok: false, reason: "key_unreadable" };
  return { ok: true, apiKey, apiSecret };
}

/** 솔라피의 답(어댑터가 정리한 것)을 한 건의 결과로. 확실할 때만 '접수됨'·'실패'로 적고, 그 밖에는 '알 수 없음'으로 적는다. */
export function settle(/** @type {any} */ read) {
  const detail = [read.code, read.message].filter(Boolean).join(" — ");
  if (read.kind === "accepted") return { status: "accepted", error: "", detail: "", stop: false };
  if (read.kind === "rejected") return { status: "failed", error: "rejected", detail, stop: false };       // 그 번호·그 글만의 문제일 수 있다: 다음 것은 계속 보낸다
  if (read.kind === "auth") return { status: "failed", error: "auth", detail, stop: true };               // 아래는 다음 것도 똑같이 될 일이다: 멈춘다
  if (read.kind === "balance") return { status: "failed", error: "balance", detail, stop: true };
  if (read.kind === "rate_limited") return { status: "failed", error: "rate_limited", detail, stop: true };
  if (read.kind === "no_response") return { status: "unknown", error: "no_response", detail: "", stop: true };
  return { status: "unknown", error: "unreadable", detail: "", stop: true };                               // 읽을 수 없는 응답: 나갔는지 모른다
}

/** 알림톡 한 건을 보내고 결과를 DB 에 적는다. */
async function sendOne(/** @type {any} */ a, /** @type {any} */ ctx, /** @type {any} */ cred, /** @type {any} */ begin, /** @type {number} */ id, /** @type {{ to: string, variables: Record<string, string> }} */ m) {
  const { db, fetchImpl, cfg, userId, log } = a;
  const conn = ctx.connection;
  const req = sendRequest({ to: m.to, from: conn.sender_no || "", pfId: conn.pf_id, templateId: conn.template_id, variables: m.variables, testBase: cfg.testBase });
  const resp = await call(fetchImpl, { ...req, authorization: await authHeader({ apiKey: cred.apiKey, apiSecret: cred.apiSecret }), timeoutMs: cfg.timeoutMs });
  let read;
  if (resp.kind !== "response") read = { kind: "no_response", code: "", message: "" };
  else { try { read = readSend(resp); } catch { read = { kind: "unreadable", code: "", message: "" }; } }      // 읽다가 실패해도 "모른다"로 다룬다
  const r = settle(read);
  const detail = scrub(r.detail, [cred.apiKey, cred.apiSecret, m.to]);
  const noted = await db.noteResult(ctx.org_id, begin.batch_id, begin.lease, { id, status: r.status, error: r.error || null, detail: detail || null, http: resp.http || null, ms: resp.ms }, userId);
  if (r.status !== "accepted") log(`message_${r.status} ${r.error} to=****${phoneTail(m.to)}`);            // 번호는 끝 4자리만
  return { id, status: r.status, error: r.error || null, detail, stop: r.stop || !!(noted && noted.halted), halted: !!(noted && noted.halted) };
}

async function doTest(/** @type {any} */ a) {
  const { userId, db, cfg } = a;
  if (!isObj(a.body) || !onlyKeys(a.body, ["action", "to"])) throw bad("keys");
  const to = Store.normalizePhone(a.body.to);
  if (!to) throw bad("to");
  let ctx = await db.context(userId, true, null);
  if (!ctx || !ctx.ok) throw new NotifyError(403, "no_org", {});
  if (ctx.role !== "owner") throw new NotifyError(403, "owner_only", {});
  if (!ctx.connection) throw new NotifyError(409, "not_connected", {});
  const fail = async (/** @type {any} */ extra) => reply(200, { ok: false, to: maskPhone(to), settings: await settingsOf(db, userId), ...extra });
  if (ctx.connection.halted) return fail({ reason: "halted" });
  if (ctx.errors_last_hour >= ctx.max_errors_per_hour) return fail({ reason: "too_many_errors" });
  const cred = await credentials(ctx, cfg);
  if (!cred.ok) return fail({ reason: cred.reason });
  // 시험 문구는 서버가 정한다(브라우저가 글을 보낼 수 없다). 템플릿의 변수마다 시험용 값을 채운다
  const ws = Store.joinWorkspace(ctx.workspace, ctx.session);
  const name = ON.cleanText(ws.settings.유통사명, 40).trim() || "오더노트";
  const md = `${+ctx.today.slice(5, 7)}/${+ctx.today.slice(8, 10)}`;
  const made = compose(ctx.connection, { text: `[${name}] 주문 확인\n(시험 발송) 오더노트 알림톡 연결 시험입니다. 실제 주문 확인이 아닙니다.`, distributor: name, client: "시험 발송", date: md, count: "0", kind: "시험" });
  if (made.error) return fail({ reason: "too_long" });
  const m = made.messages[0];
  let begin = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    begin = await db.beginSend(userId, ctx.connection.seq, "test", [{ kind: "test", part_no: 1, part_count: 1, body: m.body, phone_tail: phoneTail(to),
      fingerprint: await sha256Hex(JSON.stringify([1, ctx.org_id, "test", crypto.randomUUID()])) }]);
    if (begin.ok || begin.reason !== "stale") break;
    ctx = await db.context(userId, true, null);
    if (!ctx || !ctx.ok || !ctx.connection) throw new NotifyError(409, "not_connected", {});
  }
  if (!begin.ok) return fail({ reason: begin.reason, used: begin.used ?? null, limit: begin.limit ?? null });
  const r = await sendOne(a, ctx, cred, begin, begin.ids[0], { to, variables: m.variables });
  await db.finishSend(ctx.org_id, begin.batch_id, begin.lease, []);
  // 돌려주는 것은 결과와 사유, 식당이 받았을 글뿐이다. 키는 나가지 않는다. '접수됨'은 도착이 아니다
  return reply(200, { ok: r.status === "accepted", status: r.status, error: r.error, detail: r.detail, to: maskPhone(to), text: m.body, chars: m.body.length, id: r.id, settings: await settingsOf(db, userId) });
}

/** 미리보기·보내기가 같이 쓰는 앞부분: 요청 검증 → DB 에서 그 유통사의 연결·작업공간·오늘 작업·발송 기록 읽기 → 확인서 다시 만들기 → 계획. */
async function prepare(/** @type {any} */ a, /** @type {{ date: string, clients: string[] | null, resend: Set<string> }} */ input) {
  const ctx = await a.db.context(a.userId, true, input.date);
  if (!ctx || !ctx.ok) throw new NotifyError(403, "no_org", {});
  if (!ctx.connection) throw new NotifyError(409, "not_connected", {});
  const ws = Store.joinWorkspace(ctx.workspace, ctx.session);                // DB 에서 읽은 것도 migrate 로 다시 검증된다(번호도 여기서 다시 검증된다)
  if (!ws.session.confirmedAt) throw new NotifyError(409, "not_confirmed", {});            // 확정한 뒤에만 보낸다
  if (ws.session.confirmedDate !== input.date) throw new NotifyError(409, "date_mismatch", {});   // 화면이 고른 날이 저장된 확정분의 날이 아니다
  if (!ON.cleanText(ws.settings.유통사명, 40).trim()) throw new NotifyError(409, "no_distributor", {});
  const res = await Confirm.resolveSession(ON, Kakao, Store, ws);            // 화면과 같은 코드로 다시 읽는다. AI 를 부르지 않는다
  if (!res) throw new NotifyError(409, "session_incomplete", {});
  const p = await plan({ orgId: ctx.org_id, ws, resolved: res.resolved, conn: ctx.connection, priors: ctx.priors, date: input.date, clients: input.clients, resend: input.resend });
  return { ctx, ws, p };
}

function totals(/** @type {any[]} */ p, /** @type {number} */ unitPrice) {
  const send = p.filter((x) => SENDABLE.has(x.status));
  const messages = send.reduce((n, x) => n + x.messages.length, 0);
  const count = (/** @type {(x: any) => boolean} */ f) => p.filter(f).length;
  return { send_clients: send.length, send_messages: messages, cost_won: Math.round(messages * unitPrice), sent: count((x) => x.status === "sent"), changed: count((x) => x.status === "changed" || x.status === "partial"),
    no_phone: count((x) => x.reason === "no_phone"), rejected: count((x) => x.status === "rejected" && x.reason !== "no_phone"), unconfirmed_lines: p.reduce((n, x) => n + x.unconfirmed, 0) };
}

async function doPreview(/** @type {any} */ a) {
  const { ctx, p } = await prepare(a, parsePick(a.body, false));
  return reply(200, { ok: true, date: a.body.date, clients: planView(p), totals: totals(p, a.cfg.unitPrice), unit_price: a.cfg.unitPrice,
    limit: { used: ctx.connection.used_today, max: ctx.connection.daily_limit }, char_limit: CHAR_LIMIT, settings: ctx.settings });
}

async function doSend(/** @type {any} */ a) {
  const { userId, db, cfg } = a;
  const input = parsePick(a.body, true);
  let prep = await prepare(a, input);
  // 사람이 미리보기에서 본 것과 같은 것만 보낸다: 그 뒤 내용이 달라졌으면(표가 다르면) 그 거래처는 보내지 않는다
  const pick = (/** @type {any[]} */ p) => p.filter((x) => SENDABLE.has(x.status) && input.seen[x.client] === x.token);
  const view = (/** @type {any} */ x) => { const { messages: _m, ...rest } = planView([x])[0]; return rest; };
  const idle = (/** @type {any} */ x) => ({ ...view(x), status: !SENDABLE.has(x.status) ? (x.status === "sent" ? "already_sent" : x.status) : input.seen[x.client] === x.token ? "not_sent" : "preview_changed", messages: [] });
  const notSent = async (/** @type {any} */ extra) => reply(200, { ok: false, accepted: 0, failed: 0, unknown: 0, halted: !!prep.ctx.connection.halted, settings: await settingsOf(db, userId), ...extra,
    results: prep.p.map(idle) });
  let todo = pick(prep.p);
  if (todo.reduce((n, x) => n + x.messages.length, 0) > MAX_SEND_MESSAGES) throw bad("too_many");
  if (!todo.length) return notSent({ ok: true, nothing: true });
  if (prep.ctx.connection.halted) return notSent({ reason: "halted" });
  if (prep.ctx.errors_last_hour >= prep.ctx.max_errors_per_hour) return notSent({ reason: "too_many_errors" });
  const cred = await credentials(prep.ctx, cfg);
  if (!cred.ok) return notSent({ reason: cred.reason });

  // 자리 잡기('보내는 중'을 먼저 적는다): 계획을 세운 뒤 발송 기록이 바뀌었으면(stale) 다시 읽고 계획을 다시 세운다
  let begin = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    const rows = todo.flatMap((x) => x.messages.map((/** @type {any} */ m) => ({ client: x.client, date: input.date, kind: x.kind, part_no: m.part, part_count: m.parts, fingerprint: m.fingerprint, basis: x.basis, body: m.body, phone_tail: phoneTail(x.phone) })));
    begin = await db.beginSend(userId, prep.ctx.connection.seq, "confirm", rows);
    if (begin.ok || begin.reason !== "stale") break;
    prep = await prepare(a, input);
    todo = pick(prep.p);
    if (!todo.length) return notSent({ ok: true, nothing: true });
  }
  if (!begin.ok) return notSent({ reason: begin.reason, used: begin.used ?? null, limit: begin.limit ?? null });

  // 한 건씩 보낸다. 확실하지 않은 일이 생기면(응답 없음·읽을 수 없는 응답) 또는 다음 것도 똑같이 될 일이면(인증·잔액·호출 제한·오류가 이어져 멈춤) 거기서 멈춘다
  const flat = todo.flatMap((x) => x.messages.map((/** @type {any} */ m) => ({ client: x.client, to: x.phone, m })));
  /** @type {any[]} */
  const done = [];
  let stop = null, halted = false;
  for (let i = 0; i < flat.length; i++) {
    if (stop) { done.push({ id: begin.ids[i], status: "failed", error: "not_attempted", detail: "" }); continue; }
    let r;
    try { r = await sendOne(a, prep.ctx, cred, begin, begin.ids[i], { to: flat[i].to, variables: flat[i].m.variables }); }
    catch (e) {
      // 결과를 적지 못했다(DB 오류 등): 이 건은 '보내는 중'으로 남아 자리표가 끝나면 '알 수 없음'이 된다. 뒤의 것은 부르지 않는다
      a.log(e && typeof e === "object" && "code" in e && typeof e.code === "string" ? e.code : "note_failed");
      r = { id: begin.ids[i], status: "unknown", error: "interrupted", detail: "", stop: true, halted: false, unsaved: true };
    }
    done.push(r);
    halted = halted || !!r.halted;
    if (r.stop) stop = r.halted && r.status === "failed" && r.error === "rejected" ? "halted" : r.error || "halted";
  }
  const skipped = done.filter((r) => r.error === "not_attempted").map((r) => r.id);
  try { await db.finishSend(prep.ctx.org_id, begin.batch_id, begin.lease, skipped); } catch { a.log("finish_failed"); }

  // 거래처별 결과: 나눠 보낸 것은 전부 접수돼야 '접수됨'이다
  const byClient = new Map();
  flat.forEach((f, i) => { if (!byClient.has(f.client)) byClient.set(f.client, []); byClient.get(f.client).push({ ...done[i], part: f.m.part, parts: f.m.parts }); });
  const results = prep.p.map((x) => {
    const parts = byClient.get(x.client);
    if (!parts) return idle(x);
    const st = (/** @type {string} */ s) => parts.filter((/** @type {any} */ r) => r.status === s).length;
    const tried = parts.filter((/** @type {any} */ r) => r.error !== "not_attempted");
    const status = st("accepted") === parts.length ? "accepted" : st("unknown") ? "unknown" : !tried.length ? "not_sent" : st("accepted") ? "partial" : "failed";
    const first = parts.find((/** @type {any} */ r) => r.status !== "accepted" && r.error !== "not_attempted") || parts.find((/** @type {any} */ r) => r.status !== "accepted");
    return { ...view(x), status, error: first ? first.error : null, detail: first ? first.detail : "",
      messages: parts.map((/** @type {any} */ r) => ({ id: r.id, part: r.part, parts: r.parts, status: r.status, error: r.error, detail: r.detail })) };
  });
  const countOf = (/** @type {string} */ s) => done.filter((r) => r.status === s && r.error !== "not_attempted").length;
  return reply(200, {
    ok: !stop, results, accepted: countOf("accepted"), failed: countOf("failed"), unknown: countOf("unknown"), not_attempted: skipped.length,
    halted, ...(stop ? { reason: stop } : {}), limit: { used: begin.used, max: begin.limit }, settings: await settingsOf(db, userId),
  });
}

/**
 * 알맹이가 쓰는 DB 함수 묶음. rpc(함수 이름, 인자) 는 서버 전용 역할(service_role)로 DB 함수를 부르고 결과를 돌려준다(실패하면 던진다).
 * Edge Function(index.ts)과 테스트(진짜 SQL)가 같은 묶음을 쓴다 — 어떤 DB 함수를 어떤 인자로 부르는지가 한 곳에 있다.
 */
export function notifyDb(/** @type {(fn: string, args: Record<string, unknown>) => Promise<any>} */ rpc) {
  return {
    context: (/** @type {string} */ userId, /** @type {boolean} */ withData, /** @type {string | null} */ date) => rpc("notify_context", { p_user: userId, p_with_data: !!withData, p_date: date || null }),
    saveConnection: (/** @type {any} */ c) => rpc("notify_save_connection", { p_user: c.userId, p_pf_id: c.pfId, p_template_id: c.templateId, p_sender_no: c.sender, p_template_text: c.templateText,
      p_variables: c.variables, p_daily_limit: c.dailyLimit, p_key_cipher: c.keyCipher, p_key_tail: c.keyTail, p_secret_cipher: c.secretCipher }),
    beginSend: (/** @type {string} */ userId, /** @type {number} */ seq, /** @type {string} */ purpose, /** @type {unknown[]} */ messages) =>
      rpc("notify_begin_send", { p_user: userId, p_seq: seq, p_purpose: purpose, p_messages: messages, p_lease_seconds: 120 }),
    noteResult: (/** @type {string} */ org, /** @type {string} */ batch, /** @type {string} */ lease, /** @type {unknown} */ result, /** @type {string | null} */ userId) =>
      rpc("notify_note_result", { p_org: org, p_batch: batch, p_lease: lease, p_result: result, p_user: userId }),
    finishSend: (/** @type {string} */ org, /** @type {string} */ batch, /** @type {string} */ lease, /** @type {unknown[]} */ skipped) =>
      rpc("notify_finish_send", { p_org: org, p_batch: batch, p_lease: lease, p_skipped: skipped || [] }),
  };
}

/**
 * 서버 함수의 입구. 돌려주는 값: { status, body } — body 에는 API Key·Secret 이 들어가지 않고, 전화번호는 가려서 들어간다.
 *   db        DB 함수 묶음(Edge Function 에서는 서버 전용 클라이언트의 rpc, 테스트에서는 진짜 SQL 또는 가짜)
 *   fetchImpl 솔라피를 부르는 fetch        env 환경변수        log(오류 이름 — 전화번호는 끝 4자리만)
 */
export async function handleNotify(/** @type {{ body: any, userId: string | null | undefined, db: any, fetchImpl: any, env: Record<string, string | undefined>, log?: (code: string) => void }} */ args) {
  const log = args.log || ((/** @type {string} */ _code) => {});
  try {
    if (!args.userId) throw new NotifyError(401, "unauthorized", {});
    if (!isObj(args.body)) throw bad("body");
    const a = { ...args, log, cfg: config(args.env || {}) };
    switch (args.body.action) {
      case "connect": return await doConnect(a);
      case "test": return await doTest(a);
      case "preview": return await doPreview(a);
      case "send": return await doSend(a);
      default: throw bad("action");
    }
  } catch (e) {
    if (e instanceof NotifyError) return reply(e.status, { error: e.code, ...(e.extra && typeof e.extra.why === "string" ? { why: e.extra.why } : {}) });
    log(e && typeof e === "object" && "code" in e && typeof e.code === "string" ? e.code : "server_error");     // 내용은 남기지 않는다(오류 이름만)
    return reply(500, { error: "server_error" });
  }
}
