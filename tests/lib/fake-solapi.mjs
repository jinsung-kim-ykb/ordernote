// 테스트용 가짜 발송 서버(솔라피 흉내). 실제 솔라피에는 접속하지 않고, 어디로도 메시지를 보내지 않는다 — 받은 요청을 적어 둘 뿐이다.
//
// ⚠ 이 서버의 **응답 모양은 가정**이다.
//   솔라피의 응답 JSON 모양과 오류 코드 목록은 읽은 공식 문서에 없었다. 여기서 흉내 내는 응답은
//   supabase/functions/_shared/solapi-api.mjs 가 가정한 것과 같은 가정이다(둘이 서로 맞는다는 것만 확인할 수 있고, 진짜와 맞는지는 모른다).
//   실제 응답을 보고 어댑터를 고치면 이 파일도 같이 고친다.
//   문서에서 확인한 것([문서])은 이것뿐이다: 주소(POST /messages/v4/send-many/detail), 인증 헤더의 모양과 서명 방법,
//   date 는 ±15분, salt 는 12~64바이트, 같은 서명을 15분 안에 다시 쓰면 거절, 인증 오류는 HTTP 403 과 네 가지 이름,
//   요청 본문의 모양(messages[].to · from · kakaoOptions.pfId · templateId · variables · disableSms).
//
// 흉내 내는 것 (mode.send 로 바꾼다)
//   "ok"                접수 성공
//   "partial"           일부 실패: badNumbers 에 든 번호로 가는 것만 접수하지 않는다(나머지는 접수) — [가정] HTTP 200 + 접수되지 않은 메시지 목록
//   "balance"           잔액 부족 — [가정] HTTP 402 + 오류 이름
//   "auth"              인증 실패(키가 맞아도 거절) — [문서] HTTP 403 InvalidAPIKey.  키·서명이 실제로 틀리면 mode 와 상관없이 403 이다
//   "rate_limit"        호출 제한 — [가정] HTTP 429
//   "error"             서버 오류(HTTP 500)
//   "garbage"           JSON 이 아닌 응답(HTTP 200)
//   "weird"             JSON 이지만 가정한 모양이 아닌 응답(HTTP 200) ← 실제 응답이 가정과 다를 때를 흉내 낸다
//   "hang"              응답 없음(메시지도 받지 않는다)
//   "accept_then_drop"  메시지는 받고(= 실제라면 식당에 나간다) 응답은 주지 않는다 ← "보냈는지 알 수 없음"의 가장 나쁜 경우
// 받은 메시지는 sent 에 쌓인다 — 테스트는 여기서 "같은 확인서가 정말 한 번만 나갔는지", "번호와 글이 서버가 만든 것인지"를 본다.
import http from "node:http";
import crypto from "node:crypto";

// 한눈에 가짜인 값
export const FAKE_SOLAPI = { apiKey: "FAKEAPIKEY0000NOTREAL", apiSecret: "fake-solapi-secret-0000-not-real-xy89", pfId: "PF-FAKE-CHANNEL-0001", templateId: "TPL-FAKE-CONFIRM-0001", sender: "0200000000" };

export async function startFakeSolapi({ port = 0 } = {}) {
  const state = {
    accounts: new Map([[FAKE_SOLAPI.apiKey, FAKE_SOLAPI.apiSecret]]),
    templates: new Map([[FAKE_SOLAPI.pfId, new Set([FAKE_SOLAPI.templateId])]]),   // 채널 → 검수를 통과한 템플릿
    badNumbers: new Set(),                                     // mode "partial" 에서 접수하지 않는 번호
    mode: { send: "ok" },
    sent: [],                                                  // 받은(= 실제라면 나갔을) 메시지: { to, from, pfId, templateId, variables, disableSms }
    calls: [],                                                 // 받은 호출: { at, auth, body, http }
    signatures: new Map(),                                     // 이미 쓴 서명 → 시각
    open: new Set(),
    seq: 0,
  };
  const send = (res, status, body) => { res.writeHead(status, { "content-type": "application/json; charset=utf-8" }); res.end(typeof body === "string" ? body : JSON.stringify(body)); };
  // [가정] 오류 응답의 모양
  const fail = (errorCode, errorMessage) => ({ errorCode, errorMessage });

  /** [문서] 인증 헤더 확인. 틀리면 [status, 본문], 맞으면 null. */
  function checkAuth(header) {
    const m = /^HMAC-SHA256 apiKey=([^,]+), date=([^,]+), salt=([^,]+), signature=([0-9a-f]+)$/.exec(String(header || ""));
    if (!m) return [403, fail("InvalidAPIKey", "인증 헤더를 확인해 주세요.")];
    const [, apiKey, date, salt, signature] = m;
    const secret = state.accounts.get(apiKey);
    if (!secret) return [403, fail("InvalidAPIKey", "API Key 가 올바르지 않습니다.")];
    const t = Date.parse(date);
    if (!Number.isFinite(t) || Math.abs(Date.now() - t) > 15 * 60 * 1000) return [403, fail("RequestTimeTooSkewed", "요청 시각이 서버 시각과 15분 넘게 다릅니다.")];
    if (Buffer.byteLength(salt) < 12 || Buffer.byteLength(salt) > 64) return [403, fail("SignatureDoesNotMatch", "salt 는 12~64바이트여야 합니다.")];
    if (crypto.createHmac("sha256", secret).update(date + salt).digest("hex") !== signature) return [403, fail("SignatureDoesNotMatch", "서명이 맞지 않습니다.")];
    for (const [sig, at] of state.signatures) if (Date.now() - at > 15 * 60 * 1000) state.signatures.delete(sig);
    if (state.signatures.has(signature)) return [403, fail("DuplicatedSignature", "같은 서명을 다시 쓸 수 없습니다.")];
    state.signatures.set(signature, Date.now());
    return null;
  }

  /** 메시지 한 건을 받을 수 있는지. 받을 수 없으면 [가정한 실패 코드, 사유]. */
  function messageError(msg) {
    const k = (msg && msg.kakaoOptions) || {};
    if (!/^\d{9,12}$/.test(String(msg && msg.to))) return ["FAKE-1001", "받는 번호를 확인해 주세요."];
    if (!state.templates.has(k.pfId)) return ["FAKE-2001", "등록되지 않은 채널(pfId)입니다."];
    if (!state.templates.get(k.pfId).has(k.templateId)) return ["FAKE-2002", "검수를 통과한 템플릿이 아닙니다."];
    if (k.variables && Object.keys(k.variables).some((name) => !/^#\{[^{}]+\}$/.test(name))) return ["FAKE-2003", "변수 이름은 #{이름} 모양이어야 합니다."];
    if (state.mode.send === "partial" && state.badNumbers.has(String(msg.to))) return ["FAKE-3104", `카카오톡으로 받을 수 없는 번호입니다(${msg.to}).`];
    return null;
  }

  function handle(req, res, body) {
    const mode = state.mode.send;
    const call = { at: Date.now(), auth: String(req.headers.authorization || ""), body, http: 0 };
    state.calls.push(call);
    const reply = (status, out) => { call.http = status; return send(res, status, out); };
    if (mode === "hang") return;                                               // 응답하지 않는다(소켓은 열어 둔다). 메시지도 받지 않는다
    const bad = checkAuth(req.headers.authorization);
    if (bad) return reply(bad[0], bad[1]);
    if (mode === "auth") return reply(403, fail("InvalidAPIKey", "API Key 가 올바르지 않습니다."));
    if (mode === "rate_limit") return reply(429, fail("TooManyRequests", "요청이 너무 많습니다."));
    if (mode === "error") return reply(500, fail("InternalError", "일시적인 오류입니다."));
    if (mode === "garbage") return reply(200, "<html>Service Temporarily Unavailable</html>");
    if (mode === "balance") return reply(402, fail("NotEnoughBalance", "잔액이 부족합니다. 충전한 뒤 다시 보내 주세요."));
    const messages = body && Array.isArray(body.messages) ? body.messages : null;
    if (!messages || !messages.length) return reply(400, fail("ValidationError", "messages 를 확인해 주세요."));
    const failed = [], accepted = [];
    for (const msg of messages) {
      const err = messageError(msg);
      if (err) { failed.push({ to: String((msg && msg.to) || ""), statusCode: err[0], statusMessage: err[1] }); continue; }
      const k = msg.kakaoOptions;
      state.sent.push({ to: String(msg.to), from: msg.from == null ? null : String(msg.from), pfId: k.pfId, templateId: k.templateId, variables: { ...(k.variables || {}) }, disableSms: k.disableSms });
      accepted.push({ messageId: `MFAKE${String(++state.seq).padStart(8, "0")}`, to: String(msg.to), statusCode: "FAKE-2000", statusMessage: "접수" });
    }
    if (mode === "accept_then_drop") return req.socket.destroy();              // 메시지는 받았는데 응답이 가지 않는다
    if (mode === "weird") return reply(200, { result: "OK", accepted: accepted.length });     // 가정한 모양이 아닌 성공 응답
    // [가정] 접수 응답의 모양
    return reply(200, { groupInfo: { groupId: `GFAKE${crypto.randomBytes(6).toString("hex")}`, status: "SENDING", count: { total: messages.length, registeredSuccess: accepted.length, registeredFailed: failed.length } },
      failedMessageList: failed, messageList: accepted });
  }

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      let body = null;
      try { body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "null"); } catch { body = null; }
      if (req.method !== "POST" || url.pathname !== "/messages/v4/send-many/detail") return send(res, 404, fail("NotFound", "Not Found"));
      return handle(req, res, body);
    });
  });
  server.on("connection", (socket) => { state.open.add(socket); socket.on("close", () => state.open.delete(socket)); });   // 응답하지 않고 붙잡아 둔 연결을 끝낼 때 닫으려고
  await new Promise((r) => server.listen(port, "127.0.0.1", r));

  return {
    url: `http://127.0.0.1:${server.address().port}`,
    account: FAKE_SOLAPI,
    state, mode: state.mode, sent: state.sent, calls: state.calls, badNumbers: state.badNumbers,
    reset() { state.sent.length = 0; state.calls.length = 0; state.signatures.clear(); state.badNumbers.clear(); state.mode.send = "ok"; },
    async stop() { for (const s of state.open) s.destroy(); await new Promise((r) => { server.closeAllConnections?.(); server.close(r); }); },
  };
}

// 직접 실행하면 서버만 띄운다: node tests/lib/fake-solapi.mjs [포트]
if (import.meta.url === `file://${process.argv[1]}`) {
  const s = await startFakeSolapi({ port: Number(process.argv[2]) || 8798 });
  console.log(`가짜 발송 서버: ${s.url}  (API Key ${FAKE_SOLAPI.apiKey} · Secret ${FAKE_SOLAPI.apiSecret} · 채널 ${FAKE_SOLAPI.pfId} · 템플릿 ${FAKE_SOLAPI.templateId} — 전부 가짜 값, 어디로도 보내지 않는다)  Ctrl+C 로 종료`);
  process.on("SIGINT", async () => { await s.stop(); process.exit(0); });
}
