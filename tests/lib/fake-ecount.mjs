// 테스트용 가짜 이카운트 서버. 실제 이카운트(테스트 서버 포함)에는 접속하지 않는다.
//
// ⚠ 이 서버의 응답 모양은 **가정**이다.
//   이카운트의 공식 API 문서를 아무도 확인하지 못했다. 여기서 흉내 내는 주소·필드 이름·응답 모양은
//   supabase/functions/_shared/ecount-api.mjs 가 가정한 것과 같은 가정이다(둘이 서로 맞는다는 것만 확인할 수 있고, 진짜와 맞는지는 모른다).
//   공식 문서를 보고 어댑터를 고치면 이 파일도 같이 고친다.
//
// 흉내 내는 것 (mode 로 바꾼다)
//   로그인   login = "ok" | "fail"(인증키가 틀렸을 때의 응답) | "error"
//   저장     save  = "ok"
//                  | "partial"            일부 전표만 실패(없는 거래처코드·품목코드가 든 전표는 만들지 않고, 나머지는 만든다)
//                  | "all_or_nothing"     한 줄이라도 틀리면 아무 전표도 만들지 않는다(성공 건수 0)
//                  | "no_slip_nos"        partial 과 같지만 전표번호를 돌려주지 않는다
//                  | "expire_once"        이번 한 번은 "세션 만료"로 거절하고 그 세션을 버린다(다음부터는 ok)
//                  | "rate_limit"         호출 제한(HTTP 412)
//                  | "error"              호출 자체가 오류(Error 가 온다)
//                  | "garbage"            JSON 이 아닌 응답
//                  | "hang"               응답 없음(전표도 만들지 않는다)
//                  | "commit_then_drop"   전표는 만들고 응답은 주지 않는다 ← "보냈는지 알 수 없음"의 가장 나쁜 경우
//   호출 간격 gaps = { saveMs, loginMs, zoneMs } 를 주면 그보다 빨리 온 호출을 호출 제한으로 거절한다
// 만들어진 전표는 slips 에 쌓인다 — 테스트는 여기서 "전표가 정말 한 번만 만들어졌는지"를 본다.
import http from "node:http";
import crypto from "node:crypto";

export const FAKE_ACCOUNT = { comCode: "600001", userId: "FAKE_USER", apiKey: "fake-ecount-key-0000-not-real-ab12", zone: "ZZ" };

export async function startFakeEcount({ port = 0 } = {}) {
  const state = {
    accounts: new Map([[FAKE_ACCOUNT.comCode, { ...FAKE_ACCOUNT }]]),
    customers: new Set(["C-0001", "00123", "C-0003"]),          // 이카운트에 등록된 거래처코드(가짜)
    products: null,                                            // null = 어떤 품목코드든 받는다. Set 을 넣으면 그 안의 것만
    mode: { login: "ok", save: "ok" },
    gaps: { saveMs: 0, loginMs: 0, zoneMs: 0 },
    sessions: new Set(),
    slips: [],                                                 // 만들어진 전표: { no, date, cust, wh, lines: [{ prod, qty, remarks }] }
    calls: [],                                                 // 받은 호출: { kind, at, body, query }
    last: { zone: 0, login: 0, save: 0 },
    open: new Set(),
    seq: 0,
  };
  const counts = () => ({ zone: state.calls.filter((c) => c.kind === "zone").length, login: state.calls.filter((c) => c.kind === "login").length, save: state.calls.filter((c) => c.kind === "save").length });
  const send = (res, status, body) => { res.writeHead(status, { "content-type": "application/json; charset=utf-8" }); res.end(typeof body === "string" ? body : JSON.stringify(body)); };
  // [가정] 응답의 겉모양
  const ok = (Data) => ({ Data, Status: "200", Error: null, Timestamp: new Date().toISOString() });
  const fail = (Status, Code, Message) => ({ Data: null, Status: String(Status), Error: { Code, Message, MessageDetail: "" }, Timestamp: new Date().toISOString() });
  const tooSoon = (kind, ms) => { const now = Date.now(); const soon = ms > 0 && state.last[kind] && now - state.last[kind] < ms; state.last[kind] = now; return soon; };

  function zone(res, body) {
    if (tooSoon("zone", state.gaps.zoneMs)) return send(res, 412, fail(412, "RATE", "Too many requests (zone)"));
    const acct = state.accounts.get(String(body.COM_CODE || ""));
    if (!acct) return send(res, 200, fail(200, "100", "회사코드를 확인해 주세요."));
    return send(res, 200, ok({ ZONE: acct.zone, DOMAIN: ".ecount.com", EXPIRE_DATE: "" }));
  }

  function login(res, body) {
    if (tooSoon("login", state.gaps.loginMs)) return send(res, 412, fail(412, "RATE", "Too many requests (login)"));
    if (state.mode.login === "error") return send(res, 200, fail(500, "500", "일시적인 오류입니다."));
    const acct = state.accounts.get(String(body.COM_CODE || ""));
    const good = acct && body.USER_ID === acct.userId && body.API_CERT_KEY === acct.apiKey && body.ZONE === acct.zone && state.mode.login !== "fail";
    // [가정] 인증키가 틀렸을 때: Data.Code 가 "00" 이 아니고 Data.Message 에 사유가 온다
    if (!good) return send(res, 200, ok({ EXPIRE_DATE: "", Code: "20", Datas: null, Message: "인증키(API_CERT_KEY)가 올바르지 않습니다." }));
    const sid = `FAKE-SESSION-${crypto.randomBytes(12).toString("hex")}`;
    state.sessions.add(sid);
    return send(res, 200, ok({ EXPIRE_DATE: "", Code: "00", Datas: { COM_CODE: acct.comCode, USER_ID: acct.userId, SESSION_ID: sid }, Message: "" }));
  }

  /** 보낸 줄을 (일자, 순번)으로 묶어 전표로 본다. 틀린 줄이 든 전표는 만들지 않는다. */
  function commit(rows, { allOrNothing = false } = {}) {
    const groups = new Map();
    rows.forEach((r, i) => { const k = `${r.IO_DATE}|${r.UPLOAD_SER_NO}`; if (!groups.has(k)) groups.set(k, []); groups.get(k).push({ r, i }); });
    const lineError = (r) => (!/^\d{8}$/.test(r.IO_DATE || "") ? "일자를 확인해 주세요." : !state.customers.has(r.CUST) ? `거래처코드(${r.CUST})가 존재하지 않습니다.`
      : state.products && !state.products.has(r.PROD_CD) ? `품목코드(${r.PROD_CD})가 존재하지 않습니다.` : !r.WH_CD ? "출하창고를 입력해 주세요." : !(Number(r.QTY) > 0) ? "수량을 확인해 주세요." : "");
    const details = rows.map(() => null);
    const made = [];
    const anyBad = rows.some((r) => lineError(r));
    for (const lines of groups.values()) {
      const errors = lines.map(({ r }) => lineError(r));
      const bad = errors.some(Boolean) || (allOrNothing && anyBad);
      // [가정] 줄마다 결과가 하나씩 온다. 이 가짜 서버는 "전표가 만들어지지 않았으면 그 전표의 줄은 전부 실패"로 답한다
      lines.forEach(({ i }, n) => { details[i] = { IsSuccess: !bad, TotalError: errors[n] || (bad ? (allOrNothing && !errors.some(Boolean) ? "다른 전표에 오류가 있어 저장하지 않았습니다." : "같은 전표의 다른 줄에 오류가 있습니다.") : ""), Errors: errors[n] ? [{ ColCd: "", Message: errors[n] }] : [], Code: null }; });
      if (bad) continue;
      const first = lines[0].r;
      const no = `${first.IO_DATE}-${++state.seq}`;
      state.slips.push({ no, date: first.IO_DATE, cust: first.CUST, wh: first.WH_CD, lines: lines.map(({ r }) => ({ prod: r.PROD_CD, qty: r.QTY, remarks: r.REMARKS || "" })) });
      made.push(no);
    }
    return { details, made };
  }

  function save(req, res, body, query) {
    const mode = state.mode.save;
    if (mode === "hang") return;                                               // 응답하지 않는다(소켓은 열어 둔다)
    if (tooSoon("save", state.gaps.saveMs) || mode === "rate_limit") return send(res, 412, fail(412, "RATE", "Too many requests (save)"));
    if (mode === "garbage") return send(res, 200, "<html>Service Temporarily Unavailable</html>");
    if (mode === "error") return send(res, 200, fail(500, "500", "처리 중 오류가 발생했습니다."));
    const sid = query.get("SESSION_ID") || "";
    if (mode === "expire_once") { state.mode.save = "ok"; state.sessions.delete(sid); }
    // [가정] SESSION_ID 가 만료됐을 때: Error.Message 에 로그인을 다시 하라는 글이 온다
    if (!state.sessions.has(sid)) return send(res, 200, fail(200, "999", "Please login. (세션이 만료되었습니다. 다시 로그인해 주세요.)"));
    const rows = Array.isArray(body.SaleList) ? body.SaleList.map((x) => (x && x.BulkDatas) || {}) : [];
    if (!rows.length || rows.length > 300) return send(res, 200, fail(200, "400", "SaleList 를 확인해 주세요(1~300건)."));
    const { details, made } = commit(rows, { allOrNothing: mode === "all_or_nothing" });
    if (mode === "commit_then_drop") return req.socket.destroy();              // 전표는 만들어졌는데 응답이 가지 않는다
    // [지시문·비공식] 응답에 성공 건수가 온다.  [가정] 그 밖의 필드
    return send(res, 200, ok({ EXPIRE_DATE: "", SuccessCnt: details.filter((d) => d.IsSuccess).length, FailCnt: details.filter((d) => !d.IsSuccess).length,
      ResultDetails: details, SlipNos: mode === "no_slip_nos" ? [] : made }));
  }

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      let body = {};
      try { body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"); } catch { body = {}; }
      const kind = url.pathname === "/OAPI/V2/Zone" ? "zone" : url.pathname === "/OAPI/V2/OAPILogin" ? "login" : url.pathname === "/OAPI/V2/Sale/SaveSale" ? "save" : "";
      if (req.method !== "POST" || !kind) return send(res, 404, fail(404, "404", "Not Found"));
      state.calls.push({ kind, at: Date.now(), body, query: Object.fromEntries(url.searchParams) });
      if (kind === "zone") return zone(res, body);
      if (kind === "login") return login(res, body);
      return save(req, res, body, url.searchParams);
    });
  });
  server.on("connection", (socket) => { state.open.add(socket); socket.on("close", () => state.open.delete(socket)); });   // 응답하지 않고 붙잡아 둔 연결을 끝낼 때 닫으려고
  await new Promise((r) => server.listen(port, "127.0.0.1", r));

  return {
    url: `http://127.0.0.1:${server.address().port}`,
    account: FAKE_ACCOUNT,
    state, mode: state.mode, gaps: state.gaps, slips: state.slips, calls: state.calls, counts,
    /** 모든 세션을 버린다(이카운트 쪽에서 세션이 만료된 상황). */
    expireSessions() { state.sessions.clear(); },
    reset() { state.slips.length = 0; state.calls.length = 0; state.sessions.clear(); state.mode.login = "ok"; state.mode.save = "ok"; state.products = null; Object.assign(state.gaps, { saveMs: 0, loginMs: 0, zoneMs: 0 }); Object.assign(state.last, { zone: 0, login: 0, save: 0 }); },
    async stop() { for (const s of state.open) s.destroy(); await new Promise((r) => { server.closeAllConnections?.(); server.close(r); }); },
  };
}

// 직접 실행하면 서버만 띄운다: node tests/lib/fake-ecount.mjs [포트]
if (import.meta.url === `file://${process.argv[1]}`) {
  const s = await startFakeEcount({ port: Number(process.argv[2]) || 8799 });
  console.log(`가짜 이카운트 서버: ${s.url}  (회사코드 ${FAKE_ACCOUNT.comCode} · 사용자 ${FAKE_ACCOUNT.userId} · 인증키 ${FAKE_ACCOUNT.apiKey} — 전부 가짜 값)  Ctrl+C 로 종료`);
  process.on("SIGINT", async () => { await s.stop(); process.exit(0); });
}
