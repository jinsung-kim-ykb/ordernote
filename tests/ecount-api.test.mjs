// 이카운트 어댑터(ecount-api.mjs)와 가짜 이카운트 서버가 서로 맞는지: node --test tests/ecount-api.test.mjs
// 실제 이카운트에는 접속하지 않는다. 어댑터와 가짜 서버의 응답 모양은 같은 가정에 기대고 있다 — 이 테스트는 둘이 서로 맞는다는 것만 보여 준다.
//  - 주소: 기본은 테스트 서버, 실서버는 고를 때만. 테스트용 주소는 이 컴퓨터의 것만 받는다(인증키가 밖으로 나갈 수 없게)
//  - 요청 모양: Zone · 로그인 · 판매입력 저장(서식의 줄 → BulkDatas)
//  - 응답 읽기: 로그인 성공/실패, 저장 성공, 일부 실패, 세션 만료, 호출 제한, 읽을 수 없는 응답, 응답 없음
import test from "node:test";
import assert from "node:assert/strict";
import { SPEC, call, endpoints, loginRequest, readLogin, readSaveSale, readZone, saveSaleRequest, scrub, zoneRequest } from "../supabase/functions/_shared/ecount-api.mjs";
import { FAKE_ACCOUNT, startFakeEcount } from "./lib/fake-ecount.mjs";
import Ecount from "../web/ecount.js";

const fake = await startFakeEcount();
test.after(() => fake.stop());
const A = FAKE_ACCOUNT;
const base = { env: "test", testBase: fake.url };
const post = (req, timeoutMs = 3000) => call(fetch, { ...req, timeoutMs });
const row = (seq, cust, prod, qty, date = "20261221") => Ecount.row({ 일자: date, 순번: seq, 거래처코드: cust, 거래처명: "가람식당", 출하창고: "100", 품목코드: prod, 품목명: "대파", 규격: "1단", 수량: qty, 적요: "대파 2단" });
async function session() {
  const z = readZone(await post(zoneRequest({ ...base, comCode: A.comCode })));
  return readLogin(await post(loginRequest({ ...base, zone: z.zone, comCode: A.comCode, userId: A.userId, apiKey: A.apiKey }))).sessionId;
}

test("주소: 기본은 테스트 서버. 실서버는 env 가 prod 일 때만. Zone 은 영문·숫자만 받는다", () => {
  assert.deepEqual(endpoints({ env: "test", zone: "CC" }), { zone: "https://sboapi.ecount.com/OAPI/V2/Zone", login: "https://sboapiCC.ecount.com/OAPI/V2/OAPILogin", saveSale: "https://sboapiCC.ecount.com/OAPI/V2/Sale/SaveSale" });
  assert.deepEqual(endpoints({ env: "prod", zone: "CC" }), { zone: "https://oapi.ecount.com/OAPI/V2/Zone", login: "https://oapiCC.ecount.com/OAPI/V2/OAPILogin", saveSale: "https://oapiCC.ecount.com/OAPI/V2/Sale/SaveSale" });
  for (const env of ["", "live", undefined, "PROD"]) assert.match(endpoints({ env, zone: "CC" }).saveSale, /^https:\/\/sboapiCC\./, `모르는 값(${env})이면 테스트 서버`);
  for (const zone of ["", null, "evil.example.com/x", "CC.attacker.io", "C C", "../", "a".repeat(11)]) assert.deepEqual([endpoints({ env: "test", zone }).login, endpoints({ env: "test", zone }).saveSale], [null, null], `Zone ${zone}`);
  // 테스트용 주소: 이 컴퓨터만
  assert.match(endpoints({ env: "prod", zone: "CC", testBase: "http://127.0.0.1:8799" }).saveSale, /^http:\/\/127\.0\.0\.1:8799\/OAPI/);
  for (const bad of ["https://evil.example.com", "http://127.0.0.1.evil.example.com", "http://localhost@evil.example.com", "http://127.0.0.1:8799/x", "http://10.0.0.5:80"])
    assert.match(endpoints({ env: "test", zone: "CC", testBase: bad }).login, /^https:\/\/sboapiCC\.ecount\.com/, bad);
});

test("요청 모양: Zone · 로그인 · 판매입력 저장(서식의 줄 → BulkDatas, 빈 칸은 보내지 않는다)", () => {
  assert.deepEqual(zoneRequest({ ...base, comCode: "600001" }), { url: `${fake.url}/OAPI/V2/Zone`, body: { COM_CODE: "600001" } });
  assert.deepEqual(loginRequest({ ...base, zone: "ZZ", comCode: "600001", userId: "u", apiKey: "k" }), { url: `${fake.url}/OAPI/V2/OAPILogin`, body: { COM_CODE: "600001", USER_ID: "u", API_CERT_KEY: "k", LAN_TYPE: "ko-KR", ZONE: "ZZ" } });
  const req = saveSaleRequest({ ...base, zone: "ZZ", sessionId: "S 1&x", rows: [row(1, "C-0001", "E-V001", "2")] });
  assert.equal(req.url, `${fake.url}/OAPI/V2/Sale/SaveSale?SESSION_ID=S%201%26x`);
  assert.deepEqual(req.body, { SaleList: [{ BulkDatas: { IO_DATE: "20261221", UPLOAD_SER_NO: "1", CUST: "C-0001", CUST_DES: "가람식당", WH_CD: "100", IO_TYPE: "11", PROD_CD: "E-V001", PROD_DES: "대파", SIZE_DES: "1단", QTY: "2", REMARKS: "대파 2단" } }] });
  assert.equal(SPEC.saleFields.length, Ecount.HEAD.length, "서식의 칸마다 필드 이름이 하나씩");
  assert.deepEqual(SPEC.limits, { saveGapS: 10, loginGapS: 600, zoneGapS: 600, maxLinesPerCall: 300 });
});

test("Zone 조회 → 로그인: 성공하면 SESSION_ID 를 받는다. 인증키가 틀리면 실패 사유를 받는다", async () => {
  const z = readZone(await post(zoneRequest({ ...base, comCode: A.comCode })));
  assert.deepEqual(z, { kind: "ok", zone: "ZZ", message: "" });
  assert.equal(readZone(await post(zoneRequest({ ...base, comCode: "999999" }))).kind, "error");
  const ok = readLogin(await post(loginRequest({ ...base, zone: "ZZ", comCode: A.comCode, userId: A.userId, apiKey: A.apiKey })));
  assert.equal(ok.kind, "ok");
  assert.match(ok.sessionId, /^FAKE-SESSION-/);
  const bad = readLogin(await post(loginRequest({ ...base, zone: "ZZ", comCode: A.comCode, userId: A.userId, apiKey: "wrong-key" })));
  assert.deepEqual([bad.kind, /인증키/.test(bad.message), bad.sessionId], ["error", true, undefined]);
  fake.mode.login = "error";
  assert.equal(readLogin(await post(loginRequest({ ...base, zone: "ZZ", comCode: A.comCode, userId: A.userId, apiKey: A.apiKey }))).kind, "error");
  fake.mode.login = "ok";
  // Zone 응답이 이상하면(주소에 들어갈 수 없는 값) 받지 않는다
  assert.equal(readZone({ kind: "response", http: 200, json: { Data: { ZONE: "CC.evil.example.com" }, Status: "200", Error: null } }).kind, "error");
});

test("판매입력 저장: 성공 · 일부 실패 · 세션 만료 · 호출 제한 · 오류 · 읽을 수 없는 응답", async () => {
  const sid = await session();
  const save = async (rows, s = sid) => readSaveSale(await post(saveSaleRequest({ ...base, zone: "ZZ", sessionId: s, rows })));
  const a = await save([row(1, "C-0001", "E-V001", "2"), row(1, "C-0001", "V003", "1"), row(2, "00123", "E-V001", "3")]);
  assert.deepEqual([a.kind, a.successCnt, a.failCnt, a.details.map((d) => d.ok), a.slipNos], ["ok", 3, 0, [true, true, true], ["20261221-1", "20261221-2"]]);
  assert.deepEqual(fake.slips.map((s) => [s.no, s.cust, s.wh, s.lines.length]), [["20261221-1", "C-0001", "100", 2], ["20261221-2", "00123", "100", 1]]);
  // 일부 실패: 없는 거래처코드가 든 전표만 만들어지지 않는다
  fake.mode.save = "partial";
  const p = await save([row(1, "C-0001", "E-V001", "2"), row(2, "NOPE", "E-V001", "3"), row(3, "C-0003", "E-V001", "1")]);
  assert.deepEqual([p.kind, p.successCnt, p.failCnt, p.details.map((d) => d.ok), p.slipNos.length, /거래처코드\(NOPE\)/.test(p.details[1].message)], ["ok", 2, 1, [true, false, true], 2, true]);
  assert.equal(fake.slips.length, 4);
  fake.mode.save = "all_or_nothing";
  const n = await save([row(1, "C-0001", "E-V001", "2"), row(2, "NOPE", "E-V001", "3")]);
  assert.deepEqual([n.kind, n.successCnt, n.failCnt, n.slipNos], ["ok", 0, 2, []]);
  assert.equal(fake.slips.length, 4, "아무 전표도 만들지 않았다");
  // 세션 만료
  fake.mode.save = "expire_once";
  assert.deepEqual([(await save([row(1, "C-0001", "E-V001", "2")])).kind, fake.slips.length], ["session", 4]);
  assert.equal((await save([row(1, "C-0001", "E-V001", "2")], "FAKE-SESSION-unknown")).kind, "session");
  // 호출 제한 · 오류 · 읽을 수 없는 응답
  const again = await session();
  fake.mode.save = "rate_limit";
  assert.equal((await save([row(1, "C-0001", "E-V001", "2")], again)).kind, "rate_limited");
  fake.mode.save = "error";
  assert.deepEqual(await save([row(1, "C-0001", "E-V001", "2")], again), { kind: "error", message: "처리 중 오류가 발생했습니다." });
  fake.mode.save = "garbage";
  assert.equal((await save([row(1, "C-0001", "E-V001", "2")], again)).kind, "unreadable");
  assert.equal(fake.slips.length, 4);
  fake.mode.save = "ok";
  // 성공 건수가 없는 응답은 성공으로 읽지 않는다
  assert.equal(readSaveSale({ kind: "response", http: 200, json: { Data: { Message: "ok" }, Status: "200", Error: null } }).kind, "unreadable");
  assert.equal(readSaveSale({ kind: "response", http: 502, json: null }).kind, "unreadable");
});

test("응답 없음: 시간 초과와 끊긴 연결은 오류로 던지지 않고 '응답 없음'으로 돌려준다", async () => {
  const sid = await session();
  const req = saveSaleRequest({ ...base, zone: "ZZ", sessionId: sid, rows: [row(1, "C-0001", "E-V001", "2")] });
  const before = fake.slips.length;
  fake.mode.save = "hang";
  const h = await post(req, 300);
  assert.deepEqual([h.kind, h.why, h.json], ["no_response", "timeout", null]);
  assert.equal(fake.slips.length, before);
  fake.mode.save = "commit_then_drop";
  const d = await post(req, 3000);
  assert.deepEqual([d.kind, d.why], ["no_response", "network"]);
  assert.equal(fake.slips.length, before + 1, "전표는 만들어졌는데 응답은 오지 않은 경우 — 부른 쪽은 알 수 없다");
  fake.mode.save = "ok";
  assert.equal((await call(fetch, { url: "http://127.0.0.1:9/OAPI/V2/Zone", body: {}, timeoutMs: 1000 })).kind, "no_response");
  assert.deepEqual([(await call(fetch, { url: null, body: {}, timeoutMs: 1000 })).kind, (await call(fetch, { url: null, body: {}, timeoutMs: 1000 })).why], ["no_response", "no_url"]);
});

test("가짜 서버의 호출 간격: 정해 둔 간격보다 빨리 부르면 호출 제한으로 거절한다", async () => {
  const sid = await session();
  const req = saveSaleRequest({ ...base, zone: "ZZ", sessionId: sid, rows: [row(1, "C-0001", "E-V001", "2")] });
  fake.gaps.saveMs = 400;
  fake.state.last.save = 0;
  assert.equal(readSaveSale(await post(req)).kind, "ok");
  assert.equal(readSaveSale(await post(req)).kind, "rate_limited");
  await new Promise((r) => setTimeout(r, 450));
  assert.equal(readSaveSale(await post(req)).kind, "ok");
  fake.gaps.saveMs = 0;
});

test("이카운트가 준 글에서 인증키·SESSION_ID 를 지운다", () => {
  assert.equal(scrub(`세션 FAKE-SESSION-abc 이(가) 만료됨. 키 ${A.apiKey}`, ["FAKE-SESSION-abc", A.apiKey, null, ""]), "세션 ••• 이(가) 만료됨. 키 •••");
  assert.equal(scrub("a\nb\u0000c", []), "a b c");
  assert.equal(scrub("x".repeat(1000), []).length, 300);
});
