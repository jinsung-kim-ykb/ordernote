// 이카운트 Open API 어댑터 — 이카운트의 주소·필드 이름·응답 모양을 **이 파일 한 곳**에 모았다.
//
// ⚠ 비공식 정보에 기댄 가정이다.
//   이카운트의 전체 API 문서는 이카운트에 로그인해야 볼 수 있어서, 이 코드를 쓸 때 아무도 공식 문서를 확인하지 못했다.
//   아래에서 [지시문] 이라고 표시한 것은 docs/STAGE4.md 5번 표(개발 블로그·공개 저장소에서 본 비공식 정보)에 있는 것이고,
//   [가정] 이라고 표시한 것은 그 표에도 없어서 작업자가 가정으로 둔 것이다. 실제 이카운트 서버로는 한 번도 불러 보지 않았다.
//   공식 문서를 보고 다른 곳이 있으면 **이 파일만** 고치면 된다(서버 함수의 나머지는 이 파일이 돌려주는 "정리한 결과"만 본다).
//   하나만 예외: "줄별 결과는 보낸 줄마다 하나씩 보낸 순서대로 오고, 전표번호는 만들어진 전표의 순서대로 온다"는 가정은
//   그 정리한 결과를 전표에 짝짓는 ecount-core.mjs 의 settle() 도 같이 기대고 있다(짝이 맞지 않으면 '알 수 없음'으로 적는다).
//   대조할 항목은 docs/ECOUNT_SETUP.md 의 "공식 문서와 대조할 것"에 번호를 붙여 적어 두었다.
//
// 이 파일이 하는 일
//   - 요청 만들기: Zone 조회 · 로그인 · 판매입력 저장(SaveSale)
//   - 응답 읽기: 이카운트의 응답을 { kind: "ok" | "error" | "session" | "rate_limited" | "unreadable", … } 로 정리
//   - 부르기(call): 응답을 못 받은 경우(시간 초과·연결 끊김)를 오류로 던지지 않고 { kind: "no_response" } 로 돌려준다
// 지키는 것: 인증키와 SESSION_ID 를 로그에 남기지 않는다(이 파일은 아무것도 로그에 쓰지 않는다). 이카운트가 준 글은 길이를 자르고,
//   그 안에 인증키·SESSION_ID 가 섞여 있으면 지운 뒤에만 밖으로 내보낸다(scrub).

export const SPEC = {
  hosts: {
    // [지시문·비공식] 테스트 서버 주소는 https://sboapi{ZONE}.ecount.com/OAPI/V2/… 모양이다.
    // [가정] Zone 조회는 ZONE 을 붙이지 않은 주소(sboapi.ecount.com)로 한다.
    test: { zone: "https://sboapi.ecount.com", api: (/** @type {string} */ zone) => `https://sboapi${zone}.ecount.com` },
    // [가정] 실서버 주소는 테스트 서버 주소에서 앞의 "sb" 만 뺀 모양이다(oapi{ZONE}.ecount.com). 지시문에는 실서버 주소가 없다.
    prod: { zone: "https://oapi.ecount.com", api: (/** @type {string} */ zone) => `https://oapi${zone}.ecount.com` },
  },
  paths: {
    zone: "/OAPI/V2/Zone",                 // [가정] Zone 조회 경로
    login: "/OAPI/V2/OAPILogin",           // [가정] 로그인 경로
    saveSale: "/OAPI/V2/Sale/SaveSale",    // [지시문·비공식] 판매입력 저장 경로. SESSION_ID 는 주소의 쿼리로 붙인다
  },
  // [지시문·비공식] 로그인에 넣는 값: 회사코드, 사용자 ID, API 인증키, Zone.   [가정] 그 필드 이름과 LAN_TYPE
  loginFields: { comCode: "COM_CODE", userId: "USER_ID", apiKey: "API_CERT_KEY", zone: "ZONE", lang: "LAN_TYPE" },
  lang: "ko-KR",
  // 판매입력 한 줄(BulkDatas)의 필드 이름. web/ecount.js 의 서식(19칸)의 칸 순서와 짝을 짓는다. 빈 칸은 보내지 않는다.
  // [지시문·비공식] WH_CD(출하창고) · PROD_CD(품목코드) · QTY(수량).   [가정] 나머지 이름 전부
  saleFields: ["IO_DATE", "UPLOAD_SER_NO", "CUST", "CUST_DES", "EMP_CD", "WH_CD", "IO_TYPE", "EXCHANGE_TYPE", "EXCHANGE_RATE",
    "PROD_CD", "PROD_DES", "SIZE_DES", "QTY", "USER_PRICE_VAT", "PRICE", "SUPPLY_AMT_F", "SUPPLY_AMT", "VAT_AMT", "REMARKS"],
  // [지시문·비공식] 호출 제한: 저장은 10초에 1번, 로그인·Zone 은 10분에 1번, 한 번에 300건, 1시간 안에 오류가 30번 이어지면 막힌다.
  limits: { saveGapS: 10, loginGapS: 600, zoneGapS: 600, maxLinesPerCall: 300 },
};

const ZONE_RE = /^[0-9A-Za-z]{1,10}$/;
// 테스트 전용 주소: 이 컴퓨터(127.0.0.1 · localhost)의 가짜 이카운트 서버만 받는다 — 인증키가 밖으로 나가는 주소로 바꿀 수 없게.
const LOCAL_RE = /^http:\/\/(127\.0\.0\.1|localhost)(:\d{1,5})?$/;

/** 서버 종류(test | prod)와 Zone 으로 부를 주소를 정한다. testBase 는 테스트에서만 쓴다(가짜 이카운트 서버). */
export function endpoints(/** @type {{ env: string, zone?: string | null, testBase?: string | null }} */ { env, zone, testBase }) {
  const base = typeof testBase === "string" && LOCAL_RE.test(testBase) ? testBase : null;
  const host = env === "prod" ? SPEC.hosts.prod : SPEC.hosts.test;       // 모르는 값이면 테스트 서버
  const z = typeof zone === "string" && ZONE_RE.test(zone) ? zone : null;
  return {
    zone: (base || host.zone) + SPEC.paths.zone,
    login: z ? (base || host.api(z)) + SPEC.paths.login : null,
    saveSale: z ? (base || host.api(z)) + SPEC.paths.saveSale : null,
  };
}

// ------------------------------------------------------------ 요청 만들기
export function zoneRequest(/** @type {{ env: string, comCode: string, testBase?: string | null }} */ a) {
  return { url: endpoints(a).zone, body: { [SPEC.loginFields.comCode]: a.comCode } };
}

export function loginRequest(/** @type {{ env: string, zone: string, comCode: string, userId: string, apiKey: string, testBase?: string | null }} */ a) {
  const f = SPEC.loginFields;
  return { url: endpoints(a).login, body: { [f.comCode]: a.comCode, [f.userId]: a.userId, [f.apiKey]: a.apiKey, [f.lang]: SPEC.lang, [f.zone]: a.zone } };
}

/** 서식의 줄(web/ecount.js 의 19칸 배열)들을 판매입력 저장 요청으로 만든다. 빈 칸은 넣지 않고, 값은 전부 글자로 보낸다. */
export function saveSaleRequest(/** @type {{ env: string, zone: string, sessionId: string, rows: any[][], testBase?: string | null }} */ a) {
  const SaleList = a.rows.map((row) => {
    /** @type {Record<string, string>} */
    const BulkDatas = {};
    SPEC.saleFields.forEach((name, i) => { const v = row[i] == null ? "" : String(row[i]); if (v !== "") BulkDatas[name] = v; });
    return { BulkDatas };
  });
  return { url: `${endpoints(a).saveSale}?SESSION_ID=${encodeURIComponent(a.sessionId)}`, body: { SaleList } };
}

// ------------------------------------------------------------ 부르기
/**
 * POST 로 JSON 을 보내고 응답을 받는다. 오류를 던지지 않는다.
 *   { kind: "response", http, json }      json 은 읽지 못했으면 null
 *   { kind: "no_response", why }          why = "timeout" | "network" — 요청이 이카운트에 닿았는지, 처리됐는지 알 수 없다
 */
export async function call(/** @type {any} */ fetchImpl, /** @type {{ url: string | null, body: unknown, timeoutMs: number }} */ req) {
  if (!req.url) return { kind: "no_response", why: "no_url", http: 0, json: null, ms: 0 };
  const t0 = Date.now();
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), req.timeoutMs);
  try {
    const res = await fetchImpl(req.url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(req.body), signal: ctl.signal, redirect: "error" });
    let json = null;
    try { json = JSON.parse(await res.text()); } catch { json = null; }
    return { kind: "response", http: res.status, json: json && typeof json === "object" ? json : null, why: "", ms: Date.now() - t0 };
  } catch {
    return { kind: "no_response", why: ctl.signal.aborted ? "timeout" : "network", http: 0, json: null, ms: Date.now() - t0 };
  } finally { clearTimeout(timer); }
}

// ------------------------------------------------------------ 응답 읽기
// [가정] 응답의 겉모양: { Data: {...} | null, Status: "200", Error: null | { Code, Message } }
const text = (/** @type {unknown} */ v, max = 300) => (v == null ? "" : String(v)).replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max);
// [가정] 호출 제한에 걸렸을 때: HTTP 412 또는 429, 또는 Status 가 그 값, 또는 오류 글에 아래 표현이 있다.
const RATE_RE = /too many|rate limit|호출\s*(횟수|제한)|제한\s*(건수|횟수)/i;
// [가정] SESSION_ID 가 만료됐을 때: 오류 글에 로그인·세션을 가리키는 표현이 있다.
const SESSION_RE = /login|log in|로그인|session|세션/i;

function envelope(/** @type {any} */ resp) {
  const j = resp && resp.json;
  if (!j || typeof j !== "object") return null;
  const err = j.Error && typeof j.Error === "object" ? j.Error : null;
  const data = j.Data && typeof j.Data === "object" ? j.Data : null;
  if (!err && !data) return null;
  return { status: text(j.Status, 10), data, errorCode: err ? text(err.Code, 40) : "", errorMessage: err ? text(err.Message) : "" };
}
function failure(/** @type {any} */ resp, /** @type {any} */ env) {
  const message = env ? env.errorMessage : "";
  if (resp.http === 412 || resp.http === 429 || (env && (env.status === "412" || env.status === "429")) || RATE_RE.test(message)) return { kind: "rate_limited", message };
  if (!env) return { kind: "unreadable", message: "" };
  return null;
}

/** Zone 조회 응답. [가정] 성공: Data.ZONE 에 Zone 이 온다. → { kind: "ok", zone } */
export function readZone(/** @type {any} */ resp) {
  const env = envelope(resp);
  const bad = failure(resp, env);
  if (bad) return bad;
  const zone = env && env.data ? text(env.data.ZONE, 20) : "";
  if (env && !env.errorMessage && !env.errorCode && ZONE_RE.test(zone)) return { kind: "ok", zone, message: "" };
  return { kind: "error", message: env ? env.errorMessage : "" };
}

/** 로그인 응답. [가정] 성공: Data.Datas.SESSION_ID 에 세션이 온다(Data.Code 는 "00"). 실패 사유는 Data.Message 또는 Error.Message. → { kind: "ok", sessionId } */
export function readLogin(/** @type {any} */ resp) {
  const env = envelope(resp);
  const bad = failure(resp, env);
  if (bad) return bad;
  const d = env && env.data;
  const sid = d && d.Datas && typeof d.Datas === "object" ? d.Datas.SESSION_ID : null;
  const code = d ? text(d.Code, 20) : "";
  if (env && !env.errorMessage && !env.errorCode && typeof sid === "string" && sid.length >= 8 && sid.length <= 2000 && (code === "" || code === "00")) return { kind: "ok", sessionId: sid, message: "" };
  return { kind: "error", message: (env && env.errorMessage) || (d ? text(d.Message) : "") };
}

/**
 * 판매입력 저장 응답.
 * [지시문·비공식] 응답에 성공 건수가 온다.
 * [가정] Data.SuccessCnt · Data.FailCnt(숫자), Data.ResultDetails(보낸 줄마다 하나, 보낸 순서대로: { IsSuccess, TotalError }), Data.SlipNos(만들어진 전표번호들).
 *   → { kind: "ok", successCnt, failCnt, details: [{ ok, message }], slipNos: [...] }
 * 이 모양으로 읽히지 않으면 unreadable — 전표가 만들어졌는지 알 수 없는 것으로 다룬다.
 */
export function readSaveSale(/** @type {any} */ resp) {
  const env = envelope(resp);
  const bad = failure(resp, env);
  if (bad) return bad;
  if (env && (env.errorMessage || env.errorCode)) return { kind: SESSION_RE.test(env.errorMessage) ? "session" : "error", message: env.errorMessage };
  const d = env && env.data;
  if (!d || typeof d.SuccessCnt !== "number" || !Number.isFinite(d.SuccessCnt)) return { kind: "unreadable", message: "" };
  const details = Array.isArray(d.ResultDetails) ? d.ResultDetails.map((/** @type {any} */ x) => ({ ok: !!(x && x.IsSuccess === true), message: x ? text(x.TotalError) : "" })) : [];
  const slipNos = Array.isArray(d.SlipNos) ? d.SlipNos.map((/** @type {unknown} */ s) => text(s, 60)).filter(Boolean) : [];
  return { kind: "ok", successCnt: d.SuccessCnt, failCnt: typeof d.FailCnt === "number" ? d.FailCnt : 0, details, slipNos, message: "" };
}

/** 이카운트가 준 글에서 인증키·SESSION_ID 를 지운다(밖으로 내보내기 전에). */
export function scrub(/** @type {unknown} */ message, /** @type {(string | null | undefined)[]} */ secrets) {
  let out = text(message);
  for (const s of secrets) if (typeof s === "string" && s.length >= 4) out = out.split(s).join("•••");
  return out;
}
