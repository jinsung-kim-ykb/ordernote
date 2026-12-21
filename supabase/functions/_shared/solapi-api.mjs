// 솔라피(발송 대행사) 어댑터 — 솔라피의 주소·필드 이름·인증·응답 읽기를 **이 파일 한 곳**에 모았다.
//
// 근거 표시
//   [문서]  솔라피 공식 문서에서 확인한 것(2026-12-20~21 에 읽은 것. docs/STAGE5.md 5번 표와 작업 메모):
//           알림톡 발송 https://solapi.com/developers/api/messages-ata · 인증 https://solapi.com/developers/api/authentication-api-key
//   [가정]  공식 문서에서 확인하지 못해 작업자가 가정으로 둔 것. **응답 JSON 의 모양과 오류 코드 목록은 읽은 문서에 없었다** —
//           아래 응답 읽기(readSend)의 필드 이름은 전부 [가정]이다. 실제 솔라피 서버로는 한 번도 불러 보지 않았다(가짜 서버로만 테스트).
//           가정이 틀렸을 때 안전한 쪽으로 가도록 했다: 가정한 모양과 정확히 맞을 때만 '접수됨' 또는 '거절됨'으로 읽고,
//           그 밖의 모든 응답은 unreadable — 서버 함수는 이것을 "보냈는지 알 수 없음"으로 적고 **다시 보내지 않는다.**
//           그래서 실제 응답 모양이 가정과 다르면, 실제로는 접수된 발송이 "알 수 없음"으로 나온다(두 번 나가지는 않는다).
//   실제 응답을 본 뒤 다른 곳이 있으면 **이 파일만** 고치면 된다(서버 함수의 나머지는 이 파일이 돌려주는 { kind, … } 만 본다).
//   대조할 항목은 docs/ALIMTALK_SETUP.md 의 "배포 후 확인 목록"에 번호를 붙여 적어 두었다.
//
// 이 파일이 하는 일
//   - 요청 만들기: 알림톡 한 건(받는 번호 하나)을 보내는 요청과 인증 헤더
//   - 응답 읽기: { kind: "accepted" | "rejected" | "auth" | "balance" | "rate_limited" | "unreadable", code, message }
//   - 부르기(call): 응답을 못 받은 경우(시간 초과·연결 끊김)를 오류로 던지지 않고 { kind: "no_response" } 로 돌려준다
// 지키는 것: API Key·Secret·전화번호를 로그에 남기지 않는다(이 파일은 아무것도 로그에 쓰지 않는다). 솔라피가 준 글은 길이를 자르고,
//   그 안에 키·전화번호가 섞여 있으면 가린 뒤에만 밖으로 내보낸다(scrub).
//
// **접수와 도착은 다르다.** 이 파일이 읽는 것은 "솔라피가 발송 요청을 접수했는가"까지다. 식당 휴대폰에 실제로 도착했는지를 받는 방법
// (조회 API 인지 웹훅인지)은 확인하지 못해 만들지 않았다 — 'accepted' 를 도착이나 성공으로 읽으면 안 된다.

export const SPEC = {
  host: "https://api.solapi.com",                    // [문서]
  sendPath: "/messages/v4/send-many/detail",         // [문서] POST. 여러 건을 받는 주소지만 이 프로젝트는 **한 번에 한 건만** 보낸다(아래 sendRequest)
  auth: { scheme: "HMAC-SHA256", skewMinutes: 15, saltMin: 12, saltMax: 64 },   // [문서] date 는 서버 시간 ±15분, salt 는 12~64바이트, 요청마다 새로
  // [문서] 인증 오류는 모두 HTTP 403 이고 이 이름들로 온다.   [가정] 그 이름이 응답 본문의 어느 필드에 오는지(아래 ERROR_FIELDS)
  authErrors: ["InvalidAPIKey", "SignatureDoesNotMatch", "RequestTimeTooSkewed", "DuplicatedSignature"],
  maxChars: 1000,                                    // [문서] 변수를 채운 뒤 전체 길이가 한글 1,000자를 넘을 수 없다
  // [가정] 1,000자를 세는 방법(줄바꿈·빈칸·영문을 어떻게 세는지)은 문서에 없다. 글자 수(UTF-16)로 세고 이만큼 여유를 둔다
  charMargin: 20,
  unitPriceWon: 13,                                  // [문서] 알림톡 건당 13원(부가세 별도, 월 1만 건 미만 구간). 화면의 "예상 요금"에만 쓴다
};

// [가정] 오류 응답의 모양: { "errorCode": "<오류 이름>", "errorMessage": "<사람이 읽는 글>" }
const ERROR_FIELDS = { code: "errorCode", message: "errorMessage" };
// [가정] 접수 응답의 모양(send-many/detail):
//   { "groupInfo": { "count": { "registeredSuccess": <접수된 건수>, "registeredFailed": <접수되지 않은 건수> } },
//     "failedMessageList": [ { "statusCode": "…", "statusMessage": "…" } ] }      ← 접수되지 않은 메시지와 그 사유
const ACCEPT_FIELDS = { group: "groupInfo", count: "count", ok: "registeredSuccess", failed: "registeredFailed", failedList: "failedMessageList", failCode: "statusCode", failMessage: "statusMessage" };
// [가정] 잔액 부족일 때: 오류 이름이나 글에 아래 표현이 있다(정확한 오류 코드는 문서에서 확인하지 못했다). 맞지 않으면 그냥 "거절됨"으로 보이고 사유 글은 그대로 나온다.
const BALANCE_RE = /balance|잔액|충전|포인트\s*부족|캐시\s*부족/i;

// 테스트 전용 주소: 이 컴퓨터(127.0.0.1 · localhost)의 가짜 발송 서버만 받는다 — 키와 전화번호가 밖으로 나가는 주소로 바꿀 수 없게.
const LOCAL_RE = /^http:\/\/(127\.0\.0\.1|localhost)(:\d{1,5})?$/;

/** 부를 주소. testBase 는 테스트에서만 쓴다(가짜 발송 서버). */
export function endpoint(/** @type {{ testBase?: string | null }} */ a) {
  const base = a && typeof a.testBase === "string" && LOCAL_RE.test(a.testBase) ? a.testBase : SPEC.host;
  return base + SPEC.sendPath;
}

// ------------------------------------------------------------ 인증 헤더
const enc = new TextEncoder();
const hex = (/** @type {ArrayBuffer} */ buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");

/** [문서] salt: 12~64바이트의 불규칙한 문자열, 요청마다 새로 만든다. 여기서는 무작위 16바이트를 16진수 32자로 쓴다. */
export function newSalt() {
  return hex(crypto.getRandomValues(new Uint8Array(16)).buffer);
}

/**
 * [문서] Authorization: HMAC-SHA256 apiKey=<API Key>, date=<ISO 8601>, salt=<난수>, signature=<서명>
 * [문서] 서명 = (date + salt) 를 API Secret 으로 HMAC-SHA256 한 값의 16진수.
 */
export async function authHeader(/** @type {{ apiKey: string, apiSecret: string, date?: string, salt?: string }} */ a) {
  const date = a.date || new Date().toISOString();
  const salt = a.salt || newSalt();
  const key = await crypto.subtle.importKey("raw", enc.encode(a.apiSecret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = hex(await crypto.subtle.sign("HMAC", key, enc.encode(date + salt)));
  return `${SPEC.auth.scheme} apiKey=${a.apiKey}, date=${date}, salt=${salt}, signature=${signature}`;
}

// ------------------------------------------------------------ 요청 만들기
/**
 * 알림톡 한 건을 보내는 요청.
 * [문서] 본문: { messages: [{ to, from, kakaoOptions: { pfId, templateId, variables: { "#{변수명}": "값" }, disableSms } }] }
 * [문서] 필수: to · kakaoOptions.pfId · kakaoOptions.templateId. 문서의 필수 표에는 from(발신번호)도 있다 — 설정에 넣었으면 보내고, 비어 있으면 넣지 않는다
 *        (비어 있어도 알림톡이 나가는지는 배포 후 확인 목록에 있다).
 * [문서] disableSms 의 기본값은 false(= 알림톡이 실패하면 문자로 대신 나간다). 이 프로젝트는 "문자로 대신 보내지 않는다"이므로 **항상 true 를 명시한다.**
 * 한 번에 한 건만 보낸다: 응답에서 "어느 건이 접수됐는지"를 가정으로 짝짓지 않으려고(응답의 모양을 확인하지 못했다).
 *   variables: { 변수 이름: 값 } — 여기서 "#{이름}" 모양의 키로 바꾼다. 값은 전부 글자로 보낸다.
 */
export function sendRequest(/** @type {{ to: string, from?: string | null, pfId: string, templateId: string, variables: Record<string, unknown>, testBase?: string | null }} */ a) {
  /** @type {Record<string, string>} */
  const variables = {};
  for (const [name, value] of Object.entries(a.variables || {})) variables[`#{${name}}`] = value == null ? "" : String(value);
  const message = { to: a.to, ...(a.from ? { from: a.from } : {}), kakaoOptions: { pfId: a.pfId, templateId: a.templateId, variables, disableSms: true } };
  return { url: endpoint(a), body: { messages: [message] } };
}

// ------------------------------------------------------------ 부르기
/**
 * POST 로 JSON 을 보내고 응답을 받는다. 오류를 던지지 않는다.
 *   { kind: "response", http, json }      json 은 읽지 못했으면 null
 *   { kind: "no_response", why }          why = "timeout" | "network" — 요청이 솔라피에 닿았는지, 처리됐는지 알 수 없다
 */
export async function call(/** @type {any} */ fetchImpl, /** @type {{ url: string, body: unknown, authorization: string, timeoutMs: number }} */ req) {
  const t0 = Date.now();
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), req.timeoutMs);
  try {
    const res = await fetchImpl(req.url, { method: "POST", headers: { "content-type": "application/json", authorization: req.authorization }, body: JSON.stringify(req.body), signal: ctl.signal, redirect: "error" });
    let json = null;
    try { json = JSON.parse(await res.text()); } catch { json = null; }
    return { kind: "response", http: res.status, json: json && typeof json === "object" && !Array.isArray(json) ? json : null, why: "", ms: Date.now() - t0 };
  } catch {
    return { kind: "no_response", why: ctl.signal.aborted ? "timeout" : "network", http: 0, json: null, ms: Date.now() - t0 };
  } finally { clearTimeout(timer); }
}

// ------------------------------------------------------------ 응답 읽기
const text = (/** @type {unknown} */ v, max = 300) => (v == null ? "" : String(v)).replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max);
const isInt = (/** @type {unknown} */ v) => typeof v === "number" && Number.isInteger(v) && v >= 0;

/**
 * 알림톡 한 건을 보낸 요청의 응답을 읽는다.
 *   accepted      솔라피가 그 한 건을 접수했다(도착은 아니다)
 *   auth          인증 실패 — [문서] HTTP 403 + 정해진 오류 이름
 *   balance       잔액 부족 — [가정]
 *   rate_limited  호출 제한 — [가정] HTTP 429
 *   rejected      그 밖의 사유로 거절됐다(나가지 않았다) — [가정] HTTP 4xx + 오류 응답 모양, 또는 2xx + "접수되지 않은 메시지 1건"
 *   unreadable    위 어느 것으로도 확실히 읽히지 않는다 → 나갔는지 알 수 없는 것으로 다룬다
 * code 는 솔라피가 준 오류 이름(영문·숫자만 남긴다), message 는 솔라피가 준 글(밖으로 내보내기 전에 scrub 을 거친다).
 */
export function readSend(/** @type {any} */ resp) {
  const unreadable = { kind: "unreadable", code: "", message: "" };
  if (!resp || resp.kind !== "response" || !Number.isInteger(resp.http)) return unreadable;
  const j = resp.json;
  const errCode = j && typeof j[ERROR_FIELDS.code] === "string" ? text(j[ERROR_FIELDS.code], 60).replace(/[^0-9A-Za-z_.-]/g, "") : "";
  const errMsg = j ? text(j[ERROR_FIELDS.message]) : "";
  if (resp.http >= 200 && resp.http < 300) {
    if (!j || errCode) return unreadable;                                    // 성공 상태인데 본문이 없거나 오류 이름이 있다: 믿지 않는다
    const group = j[ACCEPT_FIELDS.group], list = j[ACCEPT_FIELDS.failedList];
    const count = group && typeof group === "object" ? group[ACCEPT_FIELDS.count] : null;
    if (!count || typeof count !== "object" || !Array.isArray(list)) return unreadable;
    const ok = count[ACCEPT_FIELDS.ok], failed = count[ACCEPT_FIELDS.failed];
    if (!isInt(ok) || !isInt(failed)) return unreadable;
    if (ok === 1 && failed === 0 && list.length === 0) return { kind: "accepted", code: "", message: "" };
    if (ok === 0 && failed === 1 && list.length === 1 && list[0] && typeof list[0] === "object") {
      const code = text(list[0][ACCEPT_FIELDS.failCode], 60).replace(/[^0-9A-Za-z_.-]/g, ""), message = text(list[0][ACCEPT_FIELDS.failMessage]);
      return { kind: BALANCE_RE.test(`${code} ${message}`) ? "balance" : "rejected", code, message };
    }
    return unreadable;                                                       // 한 건을 보냈는데 건수가 맞지 않는다
  }
  if (resp.http === 403 && SPEC.authErrors.includes(errCode)) return { kind: "auth", code: errCode, message: errMsg };
  if (resp.http >= 400 && resp.http < 500 && errCode) {
    if (resp.http === 429) return { kind: "rate_limited", code: errCode, message: errMsg };
    if (resp.http === 401 || resp.http === 403) return { kind: "auth", code: errCode, message: errMsg };        // [가정] 문서에 없는 이름의 401·403 도 인증 문제로 본다
    return { kind: BALANCE_RE.test(`${errCode} ${errMsg}`) ? "balance" : "rejected", code: errCode, message: errMsg };
  }
  return unreadable;                                                         // 5xx, 본문을 읽을 수 없는 4xx 등
}

// ------------------------------------------------------------ 가리기
/** 전화번호를 사람이 알아볼 만큼만 남긴다: 01012345678 → 010-****-5678. 번호가 아니면 "". */
export function maskPhone(/** @type {unknown} */ phone) {
  const d = String(phone ?? "").replace(/\D/g, "");
  return d.length >= 9 ? `${d.slice(0, 3)}-****-${d.slice(-4)}` : "";
}
export const phoneTail = (/** @type {unknown} */ phone) => String(phone ?? "").replace(/\D/g, "").slice(-4);

/** 솔라피가 준 글에서 키·Secret 을 지우고, 전화번호처럼 보이는 숫자는 끝 4자리만 남긴다(밖으로 내보내기 전에). */
export function scrub(/** @type {unknown} */ message, /** @type {(string | null | undefined)[]} */ secrets) {
  let out = text(message);
  for (const s of secrets || []) if (typeof s === "string" && s.length >= 4) out = out.split(s).join("•••");
  return out.replace(/(?<!\d)(\+?82[-\s.]?)?0?1[016789][-\s.]?\d{3,4}[-\s.]?(\d{4})(?!\d)/g, "***-****-$2").replace(/(?<!\d)\d{9,}(?!\d)/g, (m) => `****${m.slice(-4)}`);
}
