// 솔라피 어댑터(solapi-api.mjs)와 가짜 발송 서버가 서로 맞는지: node --test tests/solapi-api.test.mjs
// 실제 솔라피에는 접속하지 않는다. 어댑터와 가짜 서버의 **응답 모양은 같은 가정**에 기대고 있다 — 이 테스트는 둘이 서로 맞는다는 것만 보여 준다.
// (문서에서 확인한 것 — 주소·인증 헤더·요청 본문 — 은 가짜 서버가 문서대로 검사한다.)
//  - 주소: 테스트용 주소는 이 컴퓨터의 것만 받는다(키와 전화번호가 밖으로 나갈 수 없게)
//  - 요청 모양: 한 번에 한 건, 변수는 "#{이름}" 키, 문자 대체 발송은 항상 끈다(disableSms: true)
//  - 인증 헤더: 서명이 문서의 방법과 같다. 틀린 Secret·다시 쓴 서명은 거절된다
//  - 응답 읽기: 접수 · 일부 실패(그 번호만 거절) · 인증 실패 · 잔액 부족 · 호출 제한 · 읽을 수 없는 응답 · 응답 없음
//  - 가정과 다른 응답은 접수로도 실패로도 읽지 않는다(unreadable)
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { SPEC, authHeader, call, endpoint, maskPhone, newSalt, phoneTail, readSend, scrub, sendRequest } from "../supabase/functions/_shared/solapi-api.mjs";
import { FAKE_SOLAPI, startFakeSolapi } from "./lib/fake-solapi.mjs";

const fake = await startFakeSolapi();
test.after(() => fake.stop());
const F = FAKE_SOLAPI;
const TO = "01000000001";                    // 한눈에 가짜인 번호
const req = (over = {}) => sendRequest({ to: TO, from: "", pfId: F.pfId, templateId: F.templateId, variables: { 거래처명: "가람식당", 주문내용: "대파 2단\n양파 1망" }, testBase: fake.url, ...over });
async function post(over = {}, { secret = F.apiSecret, apiKey = F.apiKey, timeoutMs = 3000, authorization } = {}) {
  const r = req(over);
  return call(fetch, { ...r, authorization: authorization || await authHeader({ apiKey, apiSecret: secret }), timeoutMs });
}

test("주소: 솔라피의 발송 주소. 테스트용 주소는 이 컴퓨터의 것만 받는다", () => {
  assert.equal(endpoint({}), "https://api.solapi.com/messages/v4/send-many/detail");
  assert.equal(endpoint({ testBase: null }), "https://api.solapi.com/messages/v4/send-many/detail");
  assert.equal(endpoint({ testBase: "http://127.0.0.1:8798" }), "http://127.0.0.1:8798/messages/v4/send-many/detail");
  assert.equal(endpoint({ testBase: "http://localhost:8798" }), "http://localhost:8798/messages/v4/send-many/detail");
  for (const bad of ["https://evil.example.com", "http://127.0.0.1.evil.example.com", "http://localhost@evil.example.com", "http://127.0.0.1:8798/x", "http://10.0.0.5:80", "", 5, {}])
    assert.equal(endpoint({ testBase: bad }), "https://api.solapi.com/messages/v4/send-many/detail", String(bad));
});

test("요청 모양: 한 번에 한 건. 변수는 '#{이름}' 키로, 문자 대체 발송은 항상 끈다. 발신번호는 넣었을 때만 보낸다", () => {
  assert.deepEqual(req(), { url: `${fake.url}/messages/v4/send-many/detail`, body: { messages: [{ to: TO,
    kakaoOptions: { pfId: F.pfId, templateId: F.templateId, variables: { "#{거래처명}": "가람식당", "#{주문내용}": "대파 2단\n양파 1망" }, disableSms: true } }] } });
  assert.deepEqual(req({ from: F.sender }).body.messages[0].from, F.sender);
  assert.ok(!("from" in req({ from: null }).body.messages[0]));
  assert.deepEqual(req({ variables: { 품목수: 3, 비고: null } }).body.messages[0].kakaoOptions.variables, { "#{품목수}": "3", "#{비고}": "" }, "값은 전부 글자로");
  assert.equal(req().body.messages.length, 1);
  assert.deepEqual([SPEC.maxChars, SPEC.unitPriceWon, SPEC.auth.skewMinutes], [1000, 13, 15]);
});

test("인증 헤더: 문서의 모양과 서명 방법(date + salt 를 Secret 으로 HMAC-SHA256, 16진수). salt 는 요청마다 새로 만든다", async () => {
  const h = await authHeader({ apiKey: "KEY-FAKE", apiSecret: "secret-fake", date: "2026-12-21T00:00:00.000Z", salt: "0123456789abcdef" });
  const sig = crypto.createHmac("sha256", "secret-fake").update("2026-12-21T00:00:00.000Z" + "0123456789abcdef").digest("hex");
  assert.equal(h, `HMAC-SHA256 apiKey=KEY-FAKE, date=2026-12-21T00:00:00.000Z, salt=0123456789abcdef, signature=${sig}`);
  const a = await authHeader({ apiKey: "K", apiSecret: "s" }), b = await authHeader({ apiKey: "K", apiSecret: "s" });
  assert.notEqual(a, b);
  const m = /date=([^,]+), salt=([0-9a-f]+),/.exec(a);
  assert.ok(Math.abs(Date.parse(m[1]) - Date.now()) < 5000 && m[2].length >= SPEC.auth.saltMin && m[2].length <= SPEC.auth.saltMax);
  assert.notEqual(newSalt(), newSalt());
});

test("접수: 가짜 서버가 메시지를 받고, 어댑터는 '접수됨'으로 읽는다(도착이 아니다)", async () => {
  fake.reset();
  const r = await post();
  assert.deepEqual([r.kind, r.http], ["response", 200]);
  assert.deepEqual(readSend(r), { kind: "accepted", code: "", message: "" });
  assert.deepEqual(fake.sent, [{ to: TO, from: null, pfId: F.pfId, templateId: F.templateId, variables: { "#{거래처명}": "가람식당", "#{주문내용}": "대파 2단\n양파 1망" }, disableSms: true }]);
  assert.equal(readSend(await post({ from: F.sender })).kind, "accepted");
  assert.equal(fake.sent[1].from, F.sender);
});

test("인증 실패: 틀린 Secret · 모르는 키 · 다시 쓴 서명 · 너무 다른 시각 — 문서의 HTTP 403 과 오류 이름으로 읽는다. 메시지는 나가지 않는다", async () => {
  fake.reset();
  const wrong = await post({}, { secret: "wrong-secret-not-real" });
  assert.deepEqual([wrong.http, readSend(wrong).kind, readSend(wrong).code], [403, "auth", "SignatureDoesNotMatch"]);
  assert.deepEqual(readSend(await post({}, { apiKey: "NOPE-KEY" })).code, "InvalidAPIKey");
  const header = await authHeader({ apiKey: F.apiKey, apiSecret: F.apiSecret });
  assert.equal(readSend(await post({}, { authorization: header })).kind, "accepted");
  assert.deepEqual(readSend(await post({}, { authorization: header })).code, "DuplicatedSignature", "같은 서명을 다시 쓰면 거절된다");
  const old = await authHeader({ apiKey: F.apiKey, apiSecret: F.apiSecret, date: new Date(Date.now() - 16 * 60 * 1000).toISOString() });
  assert.deepEqual(readSend(await post({}, { authorization: old })).code, "RequestTimeTooSkewed");
  fake.mode.send = "auth";
  assert.deepEqual(readSend(await post()), { kind: "auth", code: "InvalidAPIKey", message: "API Key 가 올바르지 않습니다." });
  assert.equal(fake.sent.length, 1, "인증이 안 된 요청의 메시지는 받지 않는다");
  // 문서에 없는 이름의 403 도 인증 문제로 읽는다(가정). 본문을 읽을 수 없는 403 은 어느 쪽으로도 읽지 않는다
  assert.equal(readSend({ kind: "response", http: 403, json: { errorCode: "Forbidden", errorMessage: "x" } }).kind, "auth");
  assert.equal(readSend({ kind: "response", http: 403, json: null }).kind, "unreadable");
});

test("일부 실패 · 잔액 부족 · 호출 제한 · 틀린 템플릿: 거절된 것은 거절로, 사유와 함께 읽는다", async () => {
  fake.reset();
  fake.mode.send = "partial";
  fake.badNumbers.add("01000000002");
  assert.equal(readSend(await post()).kind, "accepted", "다른 번호는 접수된다");
  const bad = readSend(await post({ to: "01000000002" }));
  assert.deepEqual([bad.kind, bad.code, /받을 수 없는 번호/.test(bad.message)], ["rejected", "FAKE-3104", true]);
  assert.deepEqual(fake.sent.map((m) => m.to), [TO]);
  fake.mode.send = "balance";
  assert.deepEqual(readSend(await post()), { kind: "balance", code: "NotEnoughBalance", message: "잔액이 부족합니다. 충전한 뒤 다시 보내 주세요." });
  fake.mode.send = "rate_limit";
  assert.deepEqual([readSend(await post()).kind, readSend(await post()).code], ["rate_limited", "TooManyRequests"]);
  fake.mode.send = "ok";
  const tpl = readSend(await post({ templateId: "TPL-NOT-APPROVED" }));
  assert.deepEqual([tpl.kind, tpl.code, /템플릿/.test(tpl.message)], ["rejected", "FAKE-2002", true]);
  assert.equal(readSend(await post({ pfId: "PF-NOPE" })).kind, "rejected");
  assert.equal(fake.sent.length, 1);
});

test("읽을 수 없는 응답은 접수로도 실패로도 읽지 않는다(unreadable) — 가정과 모양이 다른 성공 응답도 그렇다", async () => {
  fake.reset();
  for (const mode of ["error", "garbage", "weird"]) {
    fake.mode.send = mode;
    assert.deepEqual(readSend(await post()), { kind: "unreadable", code: "", message: "" }, mode);
  }
  assert.equal(fake.sent.length, 1, "'weird' 는 메시지를 받았다(실제라면 나갔다) — 그래도 어댑터는 접수로 단정하지 않는다");
  // 손으로 만든 응답들: 건수가 맞지 않거나 필드가 빠지면 믿지 않는다
  const r = (http, json) => readSend({ kind: "response", http, json });
  const ok = { groupInfo: { count: { registeredSuccess: 1, registeredFailed: 0 } }, failedMessageList: [] };
  assert.equal(r(200, ok).kind, "accepted");
  assert.equal(r(201, ok).kind, "accepted");
  for (const j of [null, {}, { groupInfo: {} }, { groupInfo: { count: { registeredSuccess: 1, registeredFailed: 0 } } }, { ...ok, failedMessageList: [{}] },
    { groupInfo: { count: { registeredSuccess: 2, registeredFailed: 0 } }, failedMessageList: [] }, { groupInfo: { count: { registeredSuccess: "1", registeredFailed: 0 } }, failedMessageList: [] },
    { groupInfo: { count: { registeredSuccess: 1 } }, failedMessageList: [] }, { groupInfo: { count: { registeredSuccess: 0, registeredFailed: 0 } }, failedMessageList: [] },
    { groupInfo: { count: { registeredSuccess: 0, registeredFailed: 1 } }, failedMessageList: [] }, { groupInfo: { count: { registeredSuccess: 1, registeredFailed: 1 } }, failedMessageList: [{ statusCode: "x" }] },
    { ...ok, errorCode: "Something" }, { status: "success" }, { success: true }])
    assert.equal(r(200, j).kind, "unreadable", JSON.stringify(j));
  assert.equal(r(200, { groupInfo: { count: { registeredSuccess: 0, registeredFailed: 1 } }, failedMessageList: [{ statusCode: "3104", statusMessage: "사유" }] }).kind, "rejected");
  assert.equal(r(200, { groupInfo: { count: { registeredSuccess: 0, registeredFailed: 1 } }, failedMessageList: [{ statusCode: "1030", statusMessage: "잔액이 부족합니다" }] }).kind, "balance");
  for (const [http, json] of [[400, null], [400, {}], [400, { message: "bad" }], [500, { errorCode: "X", errorMessage: "y" }], [502, null], [302, ok], [0, ok]]) assert.equal(r(http, json).kind, "unreadable", `${http} ${JSON.stringify(json)}`);
  assert.equal(r(400, { errorCode: "ValidationError", errorMessage: "to 를 확인해 주세요" }).kind, "rejected");
  assert.equal(readSend(null).kind, "unreadable");
  assert.equal(readSend({ kind: "no_response" }).kind, "unreadable");
});

test("응답 없음: 오류를 던지지 않고 no_response 로 돌려준다 — 메시지를 받고도 응답이 오지 않는 경우와 구분할 수 없다", async () => {
  fake.reset();
  fake.mode.send = "hang";
  const hung = await post({}, { timeoutMs: 300 });
  assert.deepEqual([hung.kind, hung.why, hung.json, fake.sent.length], ["no_response", "timeout", null, 0]);
  fake.mode.send = "accept_then_drop";
  const dropped = await post({}, { timeoutMs: 3000 });
  assert.deepEqual([dropped.kind, dropped.why, fake.sent.length], ["no_response", "network", 1], "가짜 서버는 메시지를 받았다(실제라면 식당에 나갔다)");
  const dead = await call(fetch, { url: "http://127.0.0.1:1/messages/v4/send-many/detail", body: {}, authorization: "x", timeoutMs: 1000 });
  assert.equal(dead.kind, "no_response");
  fake.mode.send = "ok";
});

test("가리기: 전화번호는 끝 4자리만, 솔라피가 준 글의 키·Secret·전화번호는 가린다", () => {
  assert.equal(maskPhone("01012345678"), "010-****-5678");
  assert.equal(maskPhone("0111234567"), "011-****-4567");
  assert.equal(maskPhone(""), "");
  assert.equal(phoneTail("010-1234-5678"), "5678");
  assert.equal(scrub("받을 수 없는 번호입니다(01000000002).", []), "받을 수 없는 번호입니다(***-****-0002).");
  assert.equal(scrub("to 010-1234-5678 / +82 10-1234-5678 / 821012345678", []), "to ***-****-5678 / ***-****-5678 / ***-****-5678");
  assert.equal(scrub(`키 ${F.apiKey} 와 ${F.apiSecret} 가 틀립니다`, [F.apiKey, F.apiSecret]), "키 ••• 와 ••• 가 틀립니다");
  assert.equal(scrub("오류 코드 3104, 2026년 12월", []), "오류 코드 3104, 2026년 12월", "짧은 숫자는 그대로 둔다");
  assert.equal(scrub("a\nb\u0000c" + "x".repeat(400), []).length, 300);
});
