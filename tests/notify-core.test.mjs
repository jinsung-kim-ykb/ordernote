// 알림톡 서버 함수의 알맹이(notify-core.mjs) 중 DB 없이 볼 수 있는 것: node --test tests/notify-core.test.mjs
//  - API Key·Secret 암호화: 다른 유통사·다른 쓰임새·다른 비밀값으로는 풀리지 않는다
//  - 템플릿: 변수 찾기·값 채우기, 길이 제한을 넘으면 나눠서 여러 건(1/2, 2/2), 나눌 수 없으면 too_long
//  - 요청 검증: 연결 저장(템플릿의 변수마다 값의 종류가 하나씩), 미리보기·보내기(납품일과 거래처 이름만 — 번호·글을 받는 키는 없다)
//  - 솔라피의 답을 한 건의 결과로: 확실할 때만 '접수됨'·'실패', 분명하지 않으면 '알 수 없음'(그리고 멈춘다)
//  - 계획: 번호가 없는 거래처·확정하지 않은 줄·이미 보낸 것·추가분
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { CHAR_LIMIT, MAX_PARTS, NotifyError, VALUE_KINDS, compose, config, decrypt, encrypt, handleNotify, parseConnect, parsePick, plan, render, settle, sha256Hex, splitText, templateVars } from "../supabase/functions/_shared/notify-core.mjs";

const require = createRequire(import.meta.url);
const ON = require("../web/core.js");
const Store = require("../web/store.js");
const Kakao = require("../web/kakao.js");
const Confirm = require("../web/confirm.js");
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf8");
const SECRET = "test-notify-secret-not-real-0123456789";
const invalid = (fn, why) => assert.throws(fn, (e) => e instanceof NotifyError && e.status === 400 && e.code === "invalid_input" && (!why || e.extra.why === why), why);

test("설정: 비밀값은 32자 이상이어야 쓴다. 이카운트의 비밀값과 다른 이름이다", () => {
  assert.deepEqual(config({}), { secret: "", timeoutMs: 15000, unitPrice: 13, testBase: null });
  assert.equal(config({ ORDERNOTE_NOTIFY_SECRET: "short" }).secret, "");
  assert.equal(config({ ORDERNOTE_NOTIFY_SECRET: SECRET }).secret, SECRET);
  assert.equal(config({ ORDERNOTE_ECOUNT_SECRET: SECRET }).secret, "", "이카운트용 비밀값을 같이 쓰지 않는다");
  assert.deepEqual([config({ ORDERNOTE_NOTIFY_TIMEOUT_MS: "700" }).timeoutMs, config({ ORDERNOTE_NOTIFY_UNIT_PRICE: "10" }).unitPrice, config({ ORDERNOTE_NOTIFY_UNIT_PRICE: "abc" }).unitPrice], [700, 10, 13]);
  assert.equal(CHAR_LIMIT, 980, "문서의 1,000자에서 여유 20자를 뺀 것");
});

test("암호화: 같은 유통사·같은 쓰임새·같은 비밀값으로만 풀린다. 암호문에 원문이 보이지 않는다", async () => {
  const secret = "fake-solapi-secret-0000-not-real-xy89";
  const c1 = await encrypt(SECRET, "org-1", "secret", secret), c2 = await encrypt(SECRET, "org-1", "secret", secret);
  assert.match(c1, /^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
  assert.notEqual(c1, c2, "같은 값도 매번 다른 암호문");
  assert.ok(!c1.includes(secret) && !Buffer.from(c1.split(".")[2], "base64url").toString("latin1").includes(secret));
  assert.equal(await decrypt(SECRET, "org-1", "secret", c1), secret);
  assert.equal(await decrypt(SECRET, "org-2", "secret", c1), null, "다른 유통사의 행에 옮겨 붙여도 풀리지 않는다");
  assert.equal(await decrypt(SECRET, "org-1", "key", c1), null);
  assert.equal(await decrypt(`${SECRET}x`, "org-1", "secret", c1), null);
  for (const badCipher of ["", null, "v1.abc", "v2.aaaa.bbbb", c1.slice(0, -3) + "AAA", "v1.!!!.???"]) assert.equal(await decrypt(SECRET, "org-1", "secret", badCipher), null);
});

const TPL = "#{거래처명}님, 주문 내용을 안내드립니다.\n\n#{주문내용}";
const CONN = { template_text: TPL, variables: { 거래처명: "client", 주문내용: "body" } };
const VALUES = { text: "[새벽들유통] 주문 확인\n가람식당님, 12/22 납품 주문 확인드립니다. 대파 2단, 양파 1망\n변경은 이 채널로 회신 주세요.", distributor: "새벽들유통", client: "가람식당", date: "12/22", count: "2", kind: "주문" };

test("템플릿: 변수를 찾고, 값을 한 번만 채운다. 값 안의 '#{…}' 는 다시 바꾸지 않는다", () => {
  assert.deepEqual(templateVars(TPL), ["거래처명", "주문내용"]);
  assert.deepEqual(templateVars("#{a} #{b} #{a} {c} #c #{}"), ["a", "b", ""]);
  assert.deepEqual(templateVars("변수 없음"), []);
  assert.equal(render(TPL, { 거래처명: "가람식당", 주문내용: "대파 2단" }), "가람식당님, 주문 내용을 안내드립니다.\n\n대파 2단");
  assert.equal(render("#{a}/#{b}/#{c}", { a: "#{b}", b: "x" }), "#{b}/x/", "모르는 변수는 비운다");
  assert.equal(render("#{toString} #{__proto__}", {}), " ");
});

test("확인서 → 알림톡: 값의 종류대로 채운다. '내용'은 확인서에서 머리줄을 뺀 것이고, '확인서 전체'는 복사하는 글 그대로다", () => {
  const one = compose(CONN, VALUES);
  assert.deepEqual(one.messages, [{ variables: { 거래처명: "가람식당", 주문내용: "가람식당님, 12/22 납품 주문 확인드립니다. 대파 2단, 양파 1망\n변경은 이 채널로 회신 주세요." },
    body: "가람식당님, 주문 내용을 안내드립니다.\n\n가람식당님, 12/22 납품 주문 확인드립니다. 대파 2단, 양파 1망\n변경은 이 채널로 회신 주세요.", part: 1, parts: 1 }]);
  assert.equal(compose({ template_text: "#{확인서}", variables: { 확인서: "text" } }, VALUES).messages[0].body, VALUES.text, "확인서 전체를 넣는 템플릿이면 복사하는 글과 글자 하나까지 같다");
  const few = compose({ template_text: "[#{유통사명}] #{거래처명}님, #{납품일} 납품 #{구분} #{품목수}개 품목을 확인했습니다.", variables: { 유통사명: "distributor", 거래처명: "client", 납품일: "date", 구분: "kind", 품목수: "count" } }, VALUES);
  assert.equal(few.messages[0].body, "[새벽들유통] 가람식당님, 12/22 납품 주문 2개 품목을 확인했습니다.");
  assert.deepEqual(few.messages[0].variables, { 유통사명: "새벽들유통", 거래처명: "가람식당", 납품일: "12/22", 구분: "주문", 품목수: "2" });
  assert.deepEqual(VALUE_KINDS, ["text", "body", "distributor", "client", "date", "count", "kind"]);
});

test("길이 제한: 넘으면 나눠서 여러 건으로 보낸다(1/2, 2/2). 줄 사이·', ' 사이에서 끊는다. 나눌 수 없으면 too_long", () => {
  const items = Array.from({ length: 180 }, (_, i) => `품목이름${String(i + 1).padStart(3, "0")} ${i + 1}개`);
  const text = `[새벽들유통] 주문 확인\n가람식당님, 12/22 납품 주문 확인드립니다. ${items.join(", ")}\n변경은 이 채널로 회신 주세요.`;
  assert.ok(text.length > 2000);
  const made = compose(CONN, { ...VALUES, text });
  const n = made.messages.length;
  assert.ok(n >= 3 && n <= MAX_PARTS, `건수 ${n}`);
  made.messages.forEach((m, i) => {
    assert.ok(m.body.length <= CHAR_LIMIT, `${i + 1}번째 길이 ${m.body.length}`);
    assert.deepEqual([m.part, m.parts], [i + 1, n]);
    assert.ok(m.variables.주문내용.startsWith(`(${i + 1}/${n})\n`), "조각 앞에 순서를 붙인다");
    assert.ok(m.body.startsWith("가람식당님, 주문 내용을 안내드립니다.\n\n"), "템플릿의 고정 글은 건마다 그대로다");
    assert.equal(m.body, render(TPL, m.variables));
  });
  // 빠진 품목도, 두 번 나간 품목도, 잘린 품목도 없다
  const joined = made.messages.map((m) => m.variables.주문내용.replace(/^\(\d+\/\d+\)\n/, "")).join("\u0001");
  for (const it of items) assert.equal(joined.split(it).length - 1, 1, it);
  assert.ok(joined.includes("변경은 이 채널로 회신 주세요."));
  // 조각 나누기 자체
  assert.deepEqual(splitText("a, b, c\nd, e", 4), ["a, b", "c\nd", "e"]);
  assert.deepEqual(splitText("가나다라마바사", 3), ["가나다", "라마바", "사"], "끊을 곳이 없는 긴 덩어리는 글자 수로 자른다");
  assert.deepEqual(splitText("짧은 글", 100), ["짧은 글"]);
  assert.ok(splitText(text, 300).every((c) => c.length <= 300 && c.length > 0));
  // 나눌 변수가 없는(또는 둘인) 템플릿, 너무 길어 9건을 넘는 글, 템플릿의 고정 글이 너무 긴 경우
  assert.deepEqual(compose({ template_text: "#{거래처명}님 #{내용}", variables: { 거래처명: "client", 내용: "distributor" } }, { ...VALUES, distributor: "가".repeat(1200) }), { error: "too_long" });
  assert.deepEqual(compose({ template_text: "#{a}#{b}", variables: { a: "text", b: "body" } }, { ...VALUES, text }), { error: "too_long" });
  assert.deepEqual(compose(CONN, { ...VALUES, text: `머리줄\n${"가".repeat(980 * 10)}` }), { error: "too_long" });
  assert.deepEqual(compose({ template_text: `${"고".repeat(950)}#{내용}`, variables: { 내용: "body" } }, { ...VALUES, text }), { error: "too_long" });
  assert.equal(compose({ template_text: `${"고".repeat(900)}#{내용}`, variables: { 내용: "body" } }, { ...VALUES, text: `머리줄\n${"가".repeat(200)}` }).messages.length > 1, true);
});

const okConnect = () => ({ action: "connect", api_key: "FAKEAPIKEY0000NOTREAL", api_secret: "fake-solapi-secret-0000-not-real-xy89", pf_id: "PF-FAKE-0001", template_id: "TPL-FAKE-0001", sender: "02-0000-0000", template_text: TPL, variables: { 거래처명: "client", 주문내용: "body" } });
test("연결 저장 요청: 템플릿의 변수마다 값의 종류를 하나씩 받는다. 키와 Secret 은 같이 온다. 다른 키는 받지 않는다", () => {
  assert.deepEqual(parseConnect(okConnect()), { pfId: "PF-FAKE-0001", templateId: "TPL-FAKE-0001", sender: "0200000000", templateText: TPL, variables: { 거래처명: "client", 주문내용: "body" }, dailyLimit: 500,
    apiKey: "FAKEAPIKEY0000NOTREAL", apiSecret: "fake-solapi-secret-0000-not-real-xy89" });
  const noKey = parseConnect({ ...okConnect(), api_key: "", api_secret: undefined, sender: "", daily_limit: 200, template_text: ` ${TPL.replace(/\n/g, "\r\n")} ` });
  assert.deepEqual([noKey.apiKey, noKey.apiSecret, noKey.sender, noKey.dailyLimit, noKey.templateText], [null, null, "", 200, TPL]);
  for (const extra of [{ org_id: "x" }, { to: "01000000000" }, { text: "아무 글" }, { url: "https://evil.example.com" }, { provider: "other" }, { disableSms: false }]) invalid(() => parseConnect({ ...okConnect(), ...extra }), "keys");
  for (const [k, v, why = k] of [["pf_id", ""], ["pf_id", "PF 1"], ["pf_id", "p".repeat(101)], ["pf_id", 5], ["template_id", ""], ["template_id", "T\n1"],
    ["sender", "02)000"], ["sender", "1234"], ["sender", "1".repeat(16)], ["sender", 200000000],
    ["template_text", ""], ["template_text", 5], ["template_text", "가".repeat(1001)], ["template_text", "변수가 없는 글", "template_variables"], ["template_text", "#{} #{주문내용} #{거래처명}", "template_variables"],
    ["template_text", `#{${"가".repeat(21)}}`, "template_variables"], ["template_text", Array.from({ length: 11 }, (_, i) => `#{v${i}}`).join(" "), "template_variables"],
    ["variables", null], ["variables", []], ["variables", { 거래처명: "client" }], ["variables", { 거래처명: "client", 주문내용: "body", 더: "text" }], ["variables", { 거래처명: "client", 주문내용: "phone" }],
    ["variables", { 거래처명: "client", 주문내용: "아무 글이나" }], ["daily_limit", 0], ["daily_limit", 10001], ["daily_limit", 1.5], ["daily_limit", "500"],
    ["api_key", "short"], ["api_key", "has space 12345"], ["api_key", "a,b=c-123456"], ["api_key", 12345678], ["api_secret", "short"], ["api_secret", "x".repeat(201)],
    ["api_key", "", "key_pair"], ["api_secret", null, "key_pair"]]) invalid(() => parseConnect({ ...okConnect(), [k]: v }), why);
  invalid(() => parseConnect(null)); invalid(() => parseConnect([]));
});

test("미리보기·보내기 요청: 납품일과 거래처 이름만 받는다. 번호·글·템플릿을 넣을 키가 없다", () => {
  const T = "a".repeat(64);
  const p = parsePick({ action: "send", date: "2026-12-22", clients: ["가람식당", "모퉁이국밥"], resend: ["가람식당"], seen: { 가람식당: T } }, true);
  assert.deepEqual([p.date, p.clients, [...p.resend], p.seen], ["2026-12-22", ["가람식당", "모퉁이국밥"], ["가람식당"], { 가람식당: T }]);
  assert.deepEqual(parsePick({ action: "preview", date: "2026-12-22" }, false), { date: "2026-12-22", clients: null, resend: new Set(), seen: {} });
  const ok = { action: "send", date: "2026-12-22", clients: ["가람식당"], seen: { 가람식당: T } };
  // 임의 번호·임의 글을 실어 보내려는 요청은 통째로 거절한다
  for (const extra of [{ to: "01000000000" }, { phone: "01000000000" }, { phones: { 가람식당: "01000000000" } }, { text: "아무 글" }, { texts: { 가람식당: "아무 글" } }, { body: "x" }, { messages: [{ to: "01000000000", text: "x" }] },
    { variables: { "#{주문내용}": "x" } }, { template_id: "T" }, { pf_id: "P" }, { org_id: "x" }, { from: "0200000000" }, { disableSms: false }]) invalid(() => parsePick({ ...ok, ...extra }, true), "keys");
  for (const [k, v, why = k] of [["date", "내일"], ["date", "2026-02-30"], ["date", null], ["clients", "가람식당"], ["clients", []], ["clients", null], ["clients", [""]], ["clients", [" 가람식당"]], ["clients", ["a\nb"]], ["clients", ["x".repeat(61)]],
    ["clients", ["가람식당", "가람식당"]], ["clients", [{ name: "가람식당", to: "01000000000" }]], ["clients", [5]], ["clients", Array.from({ length: 501 }, (_, i) => `c${i}`)],
    ["resend", "all"], ["resend", [1]], ["seen", null], ["seen", {}], ["seen", []], ["seen", { 가람식당: "짧다" }], ["seen", { 가람식당: { text: "x" } }], ["seen", { 가람식당: T.toUpperCase() }]]) invalid(() => parsePick({ ...ok, [k]: v }, true), why);
  assert.deepEqual(parsePick({ date: "2026-12-22", clients: [] }, false).clients, [], "미리보기는 거래처를 고르지 않아도 된다");
  invalid(() => parsePick(null, false)); invalid(() => parsePick([], false));
});

test("솔라피의 답 → 한 건의 결과: 확실할 때만 접수됨·실패. 분명하지 않으면 알 수 없음. 접수됨을 도착이나 성공으로 적지 않는다", () => {
  assert.deepEqual(settle({ kind: "accepted", code: "", message: "" }), { status: "accepted", error: "", detail: "", stop: false });
  assert.deepEqual(settle({ kind: "rejected", code: "FAKE-3104", message: "사유" }), { status: "failed", error: "rejected", detail: "FAKE-3104 — 사유", stop: false }, "그 번호만의 문제일 수 있으니 다음 것은 계속 보낸다");
  for (const k of ["auth", "balance", "rate_limited"]) assert.deepEqual(settle({ kind: k, code: "X", message: "" }), { status: "failed", error: k, detail: "X", stop: true }, `${k}: 다음 것도 똑같이 될 일이라 멈춘다`);
  assert.deepEqual(settle({ kind: "no_response", code: "", message: "" }), { status: "unknown", error: "no_response", detail: "", stop: true });
  assert.deepEqual(settle({ kind: "unreadable", code: "", message: "" }), { status: "unknown", error: "unreadable", detail: "", stop: true });
  assert.deepEqual(settle({ kind: "처음 보는 값" }).status, "unknown");
  for (const k of ["accepted", "rejected", "auth", "balance", "rate_limited", "no_response", "unreadable"]) assert.ok(!["delivered", "sent", "success", "ok"].includes(settle({ kind: k, code: "", message: "" }).status));
});

// ------------------------------------------------------------ 계획
const sample = { items: read("data/items.csv"), history: read("data/history.json") };
const ORDERS = "[가람식당] [2026-12-21 20:12]\n대파 2단, 양파 1망\n---\n[모퉁이국밥] [2026-12-21 20:25]\n대파 3단\n그거 두 개\n---\n[솔밭분식] [2026-12-21 20:30]\n(사진)\n---\n[온달고깃집] [2026-12-21 20:40]\n대파 5단\n---\n";
async function workspace(orders = ORDERS) {
  const ws = Store.loadSample(Store.blank(), { ...sample, orders });
  ws.settings.sample = false;
  Object.assign(ws.session, { deliveryDate: "2026-12-22", baseDate: "2026-12-21" });
  ws.clients["가람식당"].휴대폰 = "01000000001";
  ws.clients["모퉁이국밥"].휴대폰 = "01000000002";
  ws.clients["솔밭분식"].휴대폰 = "01000000003";          // 온달고깃집은 번호 없음
  const res = await Confirm.resolveSession(ON, Kakao, Store, ws);
  return { ws, res };
}
const confirmAll = (ws, res) => Store.confirmDay(ws, res);
const planOf = (ws, res, over = {}) => plan({ orgId: "org-1", ws, resolved: res.resolved, conn: CONN, priors: [], date: "2026-12-22", clients: null, resend: new Set(), ...over });

test("계획: 확정한 줄로 서버가 글을 만든다. 번호가 없는 거래처는 빠지고, 번호는 저장된 거래처의 것이다", async () => {
  const { ws, res } = await workspace();
  // 확정하기 전: 확정한 줄이 없다
  assert.deepEqual((await planOf(ws, res)).map((x) => [x.client, x.status, x.reason]), [["가람식당", "rejected", "unconfirmed"], ["모퉁이국밥", "rejected", "unconfirmed"], ["솔밭분식", "rejected", "unconfirmed"], ["온달고깃집", "rejected", "unconfirmed"]]);
  confirmAll(ws, res);
  const p = await planOf(ws, res);
  assert.deepEqual(p.map((x) => [x.client, x.status, x.reason, x.kind, x.phone, x.messages.length]), [["가람식당", "new", "", "full", "01000000001", 1], ["모퉁이국밥", "new", "", "full", "01000000002", 1], ["솔밭분식", "new", "", "full", "01000000003", 1], ["온달고깃집", "rejected", "no_phone", null, "", 0]]);
  ON.setDistributor(ws.settings.유통사명, ws.settings.confirmFooter);
  const copy = Object.fromEntries(ON.confirmations(res.resolved).map((c) => [c.client, c.text]));
  assert.equal(p[0].messages[0].body, `가람식당님, 주문 내용을 안내드립니다.\n\n${copy["가람식당"].split("\n").slice(1).join("\n")}`);
  assert.equal(p[0].messages[0].body, "가람식당님, 주문 내용을 안내드립니다.\n\n가람식당님, 12/22 납품 주문 확인드립니다. 대파 2단, 양파 1망\n변경은 이 채널로 회신 주세요.");
  assert.match(p[1].messages[0].body, /모퉁이국밥님, 12\/22 납품 주문 확인드립니다\. 대파 3단\n※ 확인 중: 그거 2개 — 품목\/수량 확인 후 다시 연락드리겠습니다\./);
  assert.match(p[2].messages[0].body, /솔밭분식님, 주문 잘 받았습니다\./);
  for (const x of p) if (x.copy_hash) assert.equal(x.copy_hash, ON.hashText(copy[x.client]), `${x.client}: 화면이 견줄 표 = 복사하는 글의 해시`);
  assert.deepEqual([Object.keys(p[0].basis).length, Object.keys(p[1].basis).length, Object.keys(p[2].basis).length], [2, 2, 0]);
  // 지문: 유통사·거래처·납품일·글. 하나라도 다르면 다르다
  assert.equal(p[0].messages[0].fingerprint, await sha256Hex(JSON.stringify([1, "org-1", "가람식당", "2026-12-22", p[0].messages[0].body])));
  assert.notEqual((await planOf(ws, res, { orgId: "org-2" }))[0].messages[0].fingerprint, p[0].messages[0].fingerprint);
  assert.notEqual((await planOf(ws, res, { date: "2026-12-23" }))[0].messages[0].fingerprint, p[0].messages[0].fingerprint);
  // 고른 거래처만. 그 날 확정분에 없는 이름은 보낼 수 없다
  assert.deepEqual((await planOf(ws, res, { clients: ["모퉁이국밥", "없는식당"] })).map((x) => [x.client, x.status, x.reason]), [["모퉁이국밥", "new", ""], ["없는식당", "rejected", "no_order"]]);
  // 저장된 번호가 번호 모양이 아니면(누가 DB 를 직접 고쳤다) 쓰지 않는다
  ws.clients["가람식당"].휴대폰 = "02-000-0000";
  assert.deepEqual((await planOf(ws, res, { clients: ["가람식당"] })).map((x) => [x.status, x.reason, x.phone]), [["rejected", "no_phone", ""]]);
});

test("계획: 이미 보낸 것은 빼고, 확정한 뒤 늘어난 줄은 '추가분'으로 따로, 보낸 뒤 바뀐 것은 사람이 고를 때만", async () => {
  const { ws, res } = await workspace();
  confirmAll(ws, res);
  const first = await planOf(ws, res, { clients: ["가람식당"] });
  const sentRow = (x, batch = "B1", status = "accepted") => x.messages.map((m) => ({ id: 1, batch_id: batch, client: x.client, status, kind: x.kind, basis: x.basis, part_no: m.part, part_count: m.parts, fingerprint: m.fingerprint, at: "2026-12-21T12:00:00Z", by: "김대표" }));
  const priors = sentRow(first[0]);
  assert.deepEqual((await planOf(ws, res, { clients: ["가람식당"], priors })).map((x) => [x.status, x.messages.length, x.prior.by]), [["sent", 0, "김대표"]]);
  // 가람식당이 애호박을 더 시켰다(확정 전): 확정한 줄은 그대로 → 여전히 '이미 보냄', 확정하지 않은 줄 1개
  const more = await workspace(ORDERS + "[가람식당] [2026-12-21 22:10]\n애호박 3개\n---\n");
  more.ws.session.confirmedAt = ws.session.confirmedAt; more.ws.session.confirmedDate = "2026-12-22"; more.ws.session.confirmedKeys = ws.session.confirmedKeys.slice();
  const waiting = await planOf(more.ws, more.res, { clients: ["가람식당"], priors });
  assert.deepEqual(waiting.map((x) => [x.status, x.unconfirmed, x.lines]), [["sent", 1, 2]]);
  assert.equal((await planOf(more.ws, more.res, { clients: ["가람식당"] }))[0].messages[0].body, first[0].messages[0].body, "확정하지 않은 줄은 글에 넣지 않는다");
  // 다시 확정했다: 늘어난 줄만 '추가분'으로
  confirmAll(more.ws, more.res);
  const added = (await planOf(more.ws, more.res, { clients: ["가람식당"], priors }))[0];
  assert.deepEqual([added.status, added.kind, added.messages.length, Object.keys(added.basis).length], ["added", "added", 1, 1]);
  assert.equal(added.messages[0].body, `가람식당님, 주문 내용을 안내드립니다.\n\n${Confirm.ADDED_NOTE}\n가람식당님, 12/22 납품 주문 확인드립니다. 애호박 3개\n변경은 이 채널로 회신 주세요.`);
  assert.notEqual(added.messages[0].fingerprint, first[0].messages[0].fingerprint);
  assert.deepEqual((await planOf(more.ws, more.res, { clients: ["가람식당"], priors: [...priors, ...sentRow(added, "B2")] })).map((x) => x.status), ["sent"]);
  // 보낸 뒤 대파 수량을 고쳤다: 보내지 않는다. 사람이 "다시 보내기"를 고르면 전체를 다시
  const key = res.resolved.find((r) => r.order.거래처 === "가람식당" && r.item.품목코드 === "V001").key;
  ws.session.resolutions[key] = { code: "V001", qty: 9 };
  const edited = await Confirm.resolveSession(ON, Kakao, Store, ws);
  assert.deepEqual((await planOf(ws, edited, { clients: ["가람식당"], priors })).map((x) => [x.status, x.missing, x.messages.length]), [["changed", 1, 0]]);
  const forced = (await planOf(ws, edited, { clients: ["가람식당"], priors, resend: new Set(["가람식당"]) }))[0];
  assert.deepEqual([forced.status, forced.kind], ["forced", "forced"]);
  assert.match(forced.messages[0].body, /대파 9단, 양파 1망/);
  assert.notEqual(forced.token, first[0].token, "미리보기의 표는 글이 달라지면 달라진다");
  // 같은 글을 "다시 보내기": 종류가 달라 표도 다르다(사람이 다시 보내기를 고른 미리보기에서만 나간다)
  assert.notEqual((await planOf(ws, res, { clients: ["가람식당"], priors, resend: new Set(["가람식당"]) }))[0].token, first[0].token);
});

test("입구: 로그인하지 않았거나 모양이 틀린 요청은 DB 도 솔라피도 부르지 않고 거절한다", async () => {
  const calls = [];
  const db = new Proxy({}, { get: (_t, k) => (...a) => { calls.push([k, a]); throw new Error("부르면 안 된다"); } });
  const fetchImpl = () => { calls.push(["fetch"]); throw new Error("부르면 안 된다"); };
  const run = (body, userId = "u1") => handleNotify({ body, userId, db, fetchImpl, env: {} });
  assert.deepEqual(await run({ action: "preview", date: "2026-12-22" }, null), { status: 401, body: { error: "unauthorized" } });
  for (const body of [null, [], "x", {}, { action: "delete" }, { action: "send", date: "2026-12-22", clients: ["가람식당"], seen: { 가람식당: "a".repeat(64) }, to: "01000000000" },
    { action: "send", date: "2026-12-22", clients: ["가람식당"], seen: { 가람식당: "a".repeat(64) }, text: "아무 글" }, { action: "preview", date: "어제" }, { action: "test", to: "02-000-0000" }, { action: "test", to: "01000000000", text: "x" },
    { action: "connect", pf_id: "P" }]) {
    const out = await run(body);
    assert.deepEqual([out.status, out.body.error], [400, "invalid_input"], JSON.stringify(body));
  }
  assert.deepEqual(calls, []);
});
