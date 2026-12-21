// 카카오톡 채널 수신 함수(kakao-in)의 알맹이. 실행 환경(Deno Edge Function / Node 테스트)과 떨어져 있어서 가짜 요청·가짜 DB 로 테스트한다.
//
// 하는 일: 식당이 유통사의 카카오톡 채널에 보낸 글(카카오 챗봇 스킬 요청)을 받아 저장하고, 고정 문구로 바로 답한다.
//
// 지키는 것
//  * AI 도 외부 호출도 하지 않는다. DB 함수(kakao_receive) 한 번만 부르고 답한다 — 카카오 스킬은 5초 안에 응답해야 한다.
//  * 인증은 주소에 든 유통사별 수신 토큰뿐이다(카카오는 로그인 토큰을 보내지 않는다). DB 에는 토큰의 sha256 해시만 있고, 여기서도 해시로 바꿔서 찾는다.
//  * 주문을 말없이 잃어버리지 않는다. 저장하지 못했으면(모르는 토큰·꺼 둔 수신·분당 제한·DB 오류·시간 초과) 식당에게 "접수가 되지 않았다"는 답을 보낸다.
//  * 받은 글은 데이터다. 글 안에 무엇이 적혀 있든 이 함수의 동작은 바뀌지 않는다(해석하지 않고 그대로 저장만 한다).
//  * 수신 토큰과 받은 글은 로그에 남기지 않는다. log() 에는 사유 이름만 넘긴다.
//  * 오류 응답에는 오류 이름만 담는다.
//
// 카카오 요청·응답 형식(스킬 응답 형식 가이드, 2026-12-20 확인):
//   요청  { userRequest: { utterance: "보낸 글", user: { id: "봇마다 다른 사용자 키(최대 70자)", properties: { plusfriendUserKey, isFriend } } }, bot, action, intent, … }
//   응답  { version: "2.0", template: { outputs: [ { simpleText: { text: "…" } } ] } }
//   요청에는 메시지 고유 번호가 없고, 사용자 이름·전화번호도 없다.

export const MAX_BODY_CHARS = 4000;          // 받는 글 길이. extract-core.mjs 의 MAX_BODY_CHARS(= core.js 가 프롬프트에 넣는 길이)와 같다
export const MAX_REQUEST_BYTES = 64_000;     // 요청 본문 크기. 글 4000자(UTF-8 약 12KB)와 카카오가 붙이는 블록·봇 정보를 넉넉히 담는다
export const MAX_SENDER_KEY_CHARS = 100;     // 문서의 최대는 70자
export const MAX_REPLY_CHARS = 1000;         // simpleText 의 글자 수 한도
export const DEFAULT_RATE_PER_MIN = 60;      // 토큰 하나당 분당 수신 건수(환경변수 ORDERNOTE_KAKAO_RATE_PER_MIN 으로 바꾼다)
export const DB_TIMEOUT_MS = 3500;           // 이 시간 안에 저장이 끝나지 않으면 실패로 답한다(5초 제한)
export const TOKEN_RE = /^[0-9a-f]{64}$/;

export const REPLY = {
  received: "주문 접수했습니다. 확인 후 안내드리겠습니다.",                       // DB 에 문구가 없을 때만 쓴다(평소에는 유통사가 정한 문구)
  failed: "지금 접수가 되지 않습니다. 전화로 알려 주세요.",
  tooLong: "글이 너무 길어 접수하지 못했습니다. 나눠서 보내시거나 전화로 알려 주세요.",
};

const isObj = (v) => !!v && typeof v === "object" && !Array.isArray(v);
const utf8Bytes = (s) => new TextEncoder().encode(s).length;
// 제어 문자를 뺀다(줄바꿈·탭은 둔다)
const clean = (s) => String(s).replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "");
// 글 없이 주소만 온 메시지인지(사진·파일 링크). 주문 글이 아니므로 해석하지 않고 담당자가 보게 한다.
const URL_ONLY = /^(https?:\/\/\S+)(\s+https?:\/\/\S+)*$/i;

/** 주소의 마지막 조각에서 수신 토큰을 꺼낸다. 형식이 아니면 null. 예: /functions/v1/kakao-in/<토큰> , /kakao-in/<토큰> , /<토큰> */
export function tokenFromPath(pathname) {
  const last = String(pathname || "").split("/").filter(Boolean).pop() || "";
  return TOKEN_RE.test(last) ? last : null;
}

export async function sha256Hex(text) {
  const buf = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** 카카오 스킬 응답(simpleText 하나). */
export function kakaoReply(text) {
  return { version: "2.0", template: { outputs: [{ simpleText: { text: String(text).slice(0, MAX_REPLY_CHARS) } }] } };
}

/**
 * 카카오 스킬 요청에서 우리가 쓰는 것만 꺼낸다. 카카오가 보낸 모양이 아니면 null.
 * 돌려주는 값: { senderKey, plusfriendKey, isFriend, text, kind: 'text' | 'photo', tooLong }
 *   kind = 'photo' : 글이 비어 있거나 주소(링크)만 있는 메시지. 사진·파일을 보냈을 때 카카오가 무엇을 주는지는
 *                    공식 문서에 없어서(배포 후 확인 항목) "글이 아닌 것은 해석하지 않고 담당자에게 보인다"로만 처리한다.
 */
export function parseKakaoRequest(body) {
  if (!isObj(body) || !isObj(body.userRequest) || !isObj(body.userRequest.user)) return null;
  const user = body.userRequest.user;
  const senderKey = typeof user.id === "string" ? user.id.trim() : "";
  if (!senderKey || senderKey.length > MAX_SENDER_KEY_CHARS || /[\u0000-\u001f\u007f]/.test(senderKey)) return null;
  const props = isObj(user.properties) ? user.properties : {};
  const pf = props.plusfriendUserKey ?? props.plusfriend_user_key;
  const friend = props.isFriend ?? props.is_friend;
  const utterance = body.userRequest.utterance;
  const text = typeof utterance === "string" ? clean(utterance).trim() : "";
  return {
    senderKey,
    plusfriendKey: typeof pf === "string" && pf.trim() ? pf.trim().slice(0, MAX_SENDER_KEY_CHARS) : null,
    isFriend: typeof friend === "boolean" ? friend : null,
    text,
    kind: !text || URL_ONLY.test(text) ? "photo" : "text",
    tooLong: text.length > MAX_BODY_CHARS,
  };
}

export function ratePerMin(env) {
  const n = Number.parseInt(env?.ORDERNOTE_KAKAO_RATE_PER_MIN ?? "", 10);
  return Number.isFinite(n) && n >= 1 ? n : DEFAULT_RATE_PER_MIN;
}

function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error("timeout"), { code: "timeout" })), ms); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * 수신 요청 1건을 처리한다.
 *   db.receive({ tokenHash, senderKey, plusfriendKey, isFriend, text, kind, ratePerMin })
 *       → { ok: true, reply, duplicate } | { ok: false, reason: 'unknown_token' | 'disabled' | 'rate_limited' | 'blocked' | 'invalid_input' }
 *       (DB 함수 kakao_receive 의 결과 그대로. 실패하면 예외)
 *   log(code) : 서버 로그용. 사유 이름만 받는다 — 토큰·받은 글은 절대 넘기지 않는다.
 * 돌려주는 값: { status, body, stored }
 *   - 카카오가 보낸 모양이 아닌 요청: 405 / 413 / 400 과 오류 이름
 *   - 카카오가 보낸 요청: 항상 200 과 카카오 응답 형식. 저장했으면 접수 답장, 못 했으면 실패를 알리는 답장
 */
export async function handleKakaoIn({ method, pathname, rawBody, db, env = {}, timeoutMs = DB_TIMEOUT_MS, log = (_code) => {} }) {
  if (method !== "POST") return { status: 405, body: { error: "method_not_allowed" }, stored: false };
  if (typeof rawBody !== "string" || utf8Bytes(rawBody) > MAX_REQUEST_BYTES) return { status: 413, body: { error: "too_large" }, stored: false };
  let json;
  try { json = JSON.parse(rawBody); } catch { return { status: 400, body: { error: "invalid_input" }, stored: false }; }
  const msg = parseKakaoRequest(json);
  if (!msg) return { status: 400, body: { error: "invalid_input" }, stored: false };

  const fail = (reason, text = REPLY.failed) => { log(reason); return { status: 200, body: kakaoReply(text), stored: false }; };
  const token = tokenFromPath(pathname);
  if (!token) return fail("unknown_token");
  if (msg.tooLong) return fail("too_long", REPLY.tooLong);
  let res;
  try {
    res = await withTimeout(db.receive({
      tokenHash: await sha256Hex(token), senderKey: msg.senderKey, plusfriendKey: msg.plusfriendKey, isFriend: msg.isFriend,
      text: msg.text, kind: msg.kind, ratePerMin: ratePerMin(env),
    }), timeoutMs);
  } catch (e) {
    return fail(e && e.code === "timeout" ? "timeout" : "db_error");
  }
  if (!res || res.ok !== true) return fail(res && typeof res.reason === "string" && /^[a-z_]+$/.test(res.reason) ? res.reason : "db_error");
  const reply = typeof res.reply === "string" && res.reply.trim() ? res.reply : REPLY.received;
  return { status: 200, body: kakaoReply(reply), stored: !res.duplicate };
}
