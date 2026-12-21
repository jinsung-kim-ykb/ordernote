// 거래처 확인서 글 테스트: node web/confirm.test.cjs
//  - ON.confirmations 가 만드는 확인서 글(복사해서 카톡에 붙여넣는 글)이 5단계(알림톡) 작업을 시작하기 전의 결과와 글자 하나까지 같다.
//    그 결과는 tests/fixtures/confirm-golden.json 에 적어 두었다(5단계에서 core.js 의 확인서 주변을 건드리기 전에 만든 파일).
//    확인서 글을 일부러 바꿀 때만 `node web/confirm.test.cjs --write` 로 다시 만든다 — 그때는 복사 결과가 달라진다는 뜻이므로 사람에게 먼저 알린다.
const fs = require("fs");
const path = require("path");
const assert = require("assert");
const ON = require("./core.js");
const Store = require("./store.js");
const Kakao = require("./kakao.js");

const root = path.join(__dirname, "..");
const read = (p) => fs.readFileSync(path.join(root, p), "utf8");
const GOLDEN = path.join(root, "tests/fixtures/confirm-golden.json");
const sample = { items: read("data/items.csv"), history: read("data/history.json"), orders: read("input/orders.txt") };
const ecountGolden = JSON.parse(read("tests/fixtures/ecount-golden.json"));

/** 작업공간을 화면(app.js 의 parseInput → process)과 같은 순서로 읽는다. roles: 발신자 역할(카톡 내보내기 원문일 때). */
async function resultOf(ws, roles = {}) {
  const parsed = Kakao.parseMessages(ws.session.ordersText, { baseDate: ws.session.baseDate || "2026-10-17" });
  const orders = Kakao.toOrders(parsed.messages, { roles, mergeGapMin: ws.settings.mergeGapMin, clientNameFor: (n) => Store.clientNameFor(ws, n), deliveryDate: ws.session.deliveryDate });
  const catalog = new ON.Catalog(ws.items, ws.clientAliases), history = Store.history(ws);
  return ON.runOrders({ orders, catalog, history, extractor: new ON.RuleExtractor(catalog, history), cache: ws.session.extracted, resolutions: ws.session.resolutions, noDeliveryDays: ws.settings.noDeliveryDays });
}

/** 정답 파일에 적는 경우들. 이름 → 확인서 목록을 만드는 함수. */
const CASES = {
  // 샘플 주문 20건(기본 형식), 기본 유통사 이름·꼬리말
  "샘플 20건": async () => {
    const ws = Store.loadSample(Store.blank(), sample);
    ws.session.deliveryDate = "2026-10-18";
    ON.setDistributor(ws.settings.유통사명, ws.settings.confirmFooter);
    return ON.confirmations((await resultOf(ws)).resolved);
  },
  // 같은 주문의 PC 카톡 내보내기 원문(방 8개), 유통사 담당자의 글은 뺀다
  "샘플 카톡 내보내기": async () => {
    const ws = Store.loadSample(Store.blank(), { ...sample, orders: read("input/orders_kakao.txt") });
    ws.session.deliveryDate = "2026-10-18";
    ON.setDistributor(ws.settings.유통사명, ws.settings.confirmFooter);
    return ON.confirmations((await resultOf(ws, { 새벽들유통: "me" })).resolved);
  },
  // 4단계의 정답 파일에 적어 둔 작업공간 둘(담당자가 고른 줄·배운 별칭·이카운트 코드가 든 것)
  "이카운트 정답 파일 A": async () => {
    const ws = Store.migrate(JSON.parse(JSON.stringify(ecountGolden.A.workspace)));
    ON.setDistributor(ws.settings.유통사명, ws.settings.confirmFooter);
    return ON.confirmations((await resultOf(ws)).resolved);
  },
  "이카운트 정답 파일 B": async () => {
    const ws = Store.migrate(JSON.parse(JSON.stringify(ecountGolden.B.workspace)));
    ON.setDistributor(ws.settings.유통사명, ws.settings.confirmFooter);
    return ON.confirmations((await resultOf(ws)).resolved);
  },
  // 가장자리: 환산한 줄('무 반 박스'), 사진만 보낸 거래처, 확인 중인 줄만 있는 거래처, '모레'(납품일 둘), 꼬리말 없음, 다른 유통사 이름
  "가장자리": async () => {
    const ws = Store.loadSample(Store.blank(), { ...sample, orders: [
      "[가람식당] [2026-10-20 18:00]\n무 반 박스, 대파 2단\n---\n",
      "[가람식당] [2026-10-20 18:30]\n모레 양파 1망도 부탁드려요\n---\n",
      "[솔밭분식] [2026-10-20 18:10]\n(사진)\n---\n",
      "[온달고깃집] [2026-10-20 18:20]\n그거 있잖아요 그거 두 개\n---\n",
      "[모퉁이국밥] [2026-10-20 18:40]\n대파 1.5단\n깻잎 3봉\n---\n",
    ].join("") });
    ws.items.find((i) => i.품목코드 === "V007").환산 = { 박스: 20 };
    ws.session.deliveryDate = "2026-10-21";
    ws.settings.유통사명 = "한빛식자재 (주)";
    ws.settings.confirmFooter = "";
    ON.setDistributor(ws.settings.유통사명, ws.settings.confirmFooter);
    return ON.confirmations((await resultOf(ws)).resolved);
  },
};

/** web/confirm.js: 저장된 오늘 작업에서 확인서를 다시 만드는 규칙(서버 함수 notify 가 쓴다). */
async function confirmJsTests(golden) {
  const Confirm = require("./confirm.js");
  const texts = (resolved) => ON.confirmations(resolved).map((c) => ({ client: c.client, text: c.text, pending: c.pending }));
  const fresh = (k) => Store.migrate(JSON.parse(JSON.stringify(ecountGolden[k].workspace)));

  // --- 1. 저장된 오늘 작업을 다시 읽은 결과가 화면이 읽은 결과와 같다 → 서버가 만드는 확인서 = 복사해서 보내는 확인서
  for (const k of ["A", "B"]) {
    const ws = fresh(k);
    const res = await Confirm.resolveSession(ON, Kakao, Store, ws);
    ON.setDistributor(ws.settings.유통사명, ws.settings.confirmFooter);
    assert.deepStrictEqual(texts(res.resolved), golden[`이카운트 정답 파일 ${k}`], `${k}: 서버가 다시 읽어 만든 확인서가 정답 파일과 같다`);
    assert.deepStrictEqual(res.resolved.map((r) => r.key), (await resultOf(ws)).resolved.map((r) => r.key), `${k}: 줄 키도 같다`);
  }
  // 화면이 항상 채워 두는 날짜가 없는 오늘 작업은 읽지 않는다(추측하지 않는다)
  for (const gone of ["deliveryDate", "baseDate"]) { const ws = fresh("A"); ws.session[gone] = null; assert.strictEqual(await Confirm.resolveSession(ON, Kakao, Store, ws), null, gone); }

  // --- 2. 발신자 역할: 카톡 내보내기 원문(방 8개)에서 여러 방에 다 나오는 사람은 우리 담당자로 본다 — 화면(app.js)이 쓰는 것과 같은 함수다
  {
    const ws = Store.loadSample(Store.blank(), { ...sample, orders: read("input/orders_kakao.txt") });
    ws.settings.담당자이름 = [];                     // 설정에 이름이 없어도 추론한다
    Object.assign(ws.session, { deliveryDate: "2026-10-18", baseDate: "2026-10-17" });
    const parsed = Kakao.parseMessages(ws.session.ordersText, { baseDate: ws.session.baseDate });
    const r = Confirm.roles(ON, ws, Kakao.senderStats(parsed.messages), parsed);
    assert.deepStrictEqual([r.roles["새벽들유통"], r.inferred, Object.values(r.roles).filter((x) => x === "order").length], ["me", ["새벽들유통"], 8]);
    ON.setDistributor("새벽들유통", "변경은 이 채널로 회신 주세요.");
    assert.deepStrictEqual(texts((await Confirm.resolveSession(ON, Kakao, Store, ws)).resolved), golden["샘플 카톡 내보내기"], "카톡 내보내기 원문도 정답 파일과 같다");
    // 저장된 선택이 추론보다 먼저다: 담당자가 '제외'로 바꾼 거래처는 서버가 읽을 때도 빠진다
    ws.session.senders = { 가람식당: "skip", 새벽들유통: "me" };
    const res = await Confirm.resolveSession(ON, Kakao, Store, ws);
    assert.ok(!res.orders.some((o) => o.거래처 === "가람식당") && res.orders.some((o) => o.거래처 === "모퉁이국밥"));
    // 설정의 담당자 이름
    ws.session.senders = {}; ws.settings.담당자이름 = ["모퉁이국밥"];
    assert.strictEqual(Confirm.roles(ON, ws, Kakao.senderStats(parsed.messages), parsed).roles["모퉁이국밥"], "me");
  }

  // --- 3. 읽는 방법이 AI 면: 화면이 읽어 저장해 둔 결과만 쓰고(AI 를 부르지 않는다), 없는 주문은 기본 방식으로 읽는다
  {
    const ws = fresh("A");
    const rule = await Confirm.resolveSession(ON, Kakao, Store, ws);
    ws.settings.engine = "llm";
    const o = rule.orders.find((x) => x.거래처 === "모퉁이국밥");
    const ck = `${o.key}@${o.납품일기본 || ""}@${Confirm.SERVER_AI_NAME}@${ON.hashText(o.본문)}`;
    ws.session.extracted = { [ck]: { lines: [{ 품목명_원문: "대파", 규격: null, 수량: 77, 단위: "단", 납품일: "2026-10-18", 메모: null, 확신도: 0.99 }] } };
    const before = JSON.stringify(ws.session.extracted);
    const ai = await Confirm.resolveSession(ON, Kakao, Store, ws);
    ON.setDistributor(ws.settings.유통사명, ws.settings.confirmFooter);
    const t = texts(ai.resolved);
    assert.deepStrictEqual(ai.resolved.filter((r) => r.order.key === o.key).map((r) => [r.item.품목코드, r.수량, r.status]), [["V001", 77, "정상"]], "저장해 둔 AI 결과를 쓴다");
    assert.notStrictEqual(t.find((c) => c.client === "모퉁이국밥").text, golden["이카운트 정답 파일 A"].find((c) => c.client === "모퉁이국밥").text);
    assert.deepStrictEqual(t.filter((c) => c.client !== "모퉁이국밥"), golden["이카운트 정답 파일 A"].filter((c) => c.client !== "모퉁이국밥"), "저장된 결과가 없는 주문은 기본 방식과 같다");
    assert.strictEqual(JSON.stringify(ws.session.extracted), before, "오늘 작업의 캐시를 고치지 않는다");
    assert.strictEqual(ai.summary.cachedOrders, 1);
    // 서버 모드에 없는 읽기 방식(claude.ai 계정)은 화면처럼 기본 방식으로 읽는다
    ws.settings.engine = "claude";
    assert.deepStrictEqual(texts((await Confirm.resolveSession(ON, Kakao, Store, ws)).resolved), golden["이카운트 정답 파일 A"]);
  }

  // --- 4. 확정한 줄만 고른다. 한 거래처의 확인서 글은 복사해서 보내는 글과 같다
  {
    const ws = fresh("B");
    const res = await Confirm.resolveSession(ON, Kakao, Store, ws);
    // 확정하기 전: 확정한 줄이 없다
    const none = Confirm.clientRows(ON, ws, res.resolved);
    assert.ok([...none.values()].every((g) => g.rows.length === 0 && g.unconfirmed > 0 && !Object.keys(g.basis).length));
    // 가람식당의 첫 주문까지만 확정된 상태로 둔다 → 나머지 줄은 "확정한 뒤에 들어온 줄"
    const garam = res.resolved.filter((r) => r.order.거래처 === "가람식당");
    const firstOrder = garam.filter((r) => r.order === garam[0].order);
    ws.session.confirmedAt = "2026-10-17T13:00:00.000Z"; ws.session.confirmedDate = "2026-10-18";
    ws.session.confirmedKeys = res.resolved.filter((r) => r.order.거래처 !== "가람식당").map((r) => r.key).concat(firstOrder.map((r) => r.key));
    const groups = Confirm.clientRows(ON, ws, res.resolved);
    const g = groups.get("가람식당");
    assert.deepStrictEqual([g.rows.length, g.unconfirmed, garam.length], [firstOrder.length, garam.length - firstOrder.length, garam.length]);
    assert.ok(garam.length > firstOrder.length, "가람식당은 주문이 둘 이상이다(이 테스트의 전제)");
    assert.deepStrictEqual(Object.keys(g.basis), firstOrder.filter(Confirm.shows).map((r) => r.key));
    // 전부 확정한 거래처: 글이 정답 파일(= 복사해서 보내는 글)과 같다. 납품일 표기·품목 수도 그 글과 맞는다
    for (const want of golden["이카운트 정답 파일 B"].filter((c) => c.client !== "가람식당")) {
      const rows = groups.get(want.client).rows;
      const c = Confirm.confirmationFor(ON, ws, rows, want.client);
      assert.deepStrictEqual({ client: c.client, text: c.text, pending: c.pending }, want, want.client);
      if (Confirm.itemCount(rows)) assert.ok(c.text.includes(`${want.client}님, ${Confirm.whenText(rows)} 납품 주문 확인드립니다. `), `${want.client}: 납품일 표기`);
      assert.strictEqual(Confirm.itemCount(rows), c.text.includes("납품 주문 확인드립니다. ") ? c.text.split("\n")[1].split("납품 주문 확인드립니다. ")[1].split(", ").length : 0, `${want.client}: 품목 수`);
    }
    // 유통사 이름이 비어 있으면 만들지 않는다(앞서 쓰던 다른 유통사의 이름이 들어가지 않게). 다른 거래처의 줄이 섞여도 만들지 않는다
    const moks = groups.get("모퉁이국밥").rows;
    ON.setDistributor("앞서 쓰던 유통사", "앞서 쓰던 꼬리말");
    assert.strictEqual(Confirm.confirmationFor(ON, { ...ws, settings: { ...ws.settings, 유통사명: "  " } }, moks, "모퉁이국밥"), null);
    assert.strictEqual(Confirm.confirmationFor(ON, ws, [...moks, ...groups.get("솔밭분식").rows], "모퉁이국밥"), null);
    assert.strictEqual(Confirm.confirmationFor(ON, ws, [], "모퉁이국밥"), null);
    const mine = Confirm.confirmationFor(ON, { ...ws, settings: { ...ws.settings, 유통사명: "한빛식자재", confirmFooter: "" } }, moks, "모퉁이국밥");
    assert.ok(mine.text.startsWith("[한빛식자재] 주문 확인\n모퉁이국밥님, ") && !mine.text.includes("앞서 쓰던") && !mine.text.includes("회신"), mine.text);
    // 추가분: 머리줄 다음에 안내 한 줄. 나머지 글은 그대로다
    const added = Confirm.addedText(mine.text).split("\n");
    assert.deepStrictEqual([added[0], added[1], added.slice(2).join("\n")], ["[한빛식자재] 주문 확인", Confirm.ADDED_NOTE, mine.text.split("\n").slice(1).join("\n")]);
  }

  // --- 5. 이미 보낸 것과 견주기: 처음 / 이미 보냄 / 추가분 / 보낸 뒤 바뀜 / 다시 보내기 / 일부만 나감
  {
    const plan = (basis, priors, forced = false) => { const p = Confirm.planClient({ basis, priors, forced }); return [p.status, p.keys, p.missing]; };
    const prior = (batch, status, basis, kind = "full", extra = {}) => ({ id: Math.random(), batch_id: batch, status, kind, basis, part_no: 1, part_count: 1, at: "t", by: "김대표", ...extra });
    const b1 = { k1: "a", k2: "b" };
    assert.deepStrictEqual(plan(b1, []), ["new", ["k1", "k2"], 0]);
    assert.deepStrictEqual(plan(b1, [prior("B1", "failed", b1), prior("B2", "void", b1)]), ["new", ["k1", "k2"], 0], "거절됐거나 사람이 '가지 않았다'고 확인한 것은 없던 일");
    for (const st of ["accepted", "sending", "unknown"]) assert.deepStrictEqual(plan(b1, [prior("B1", st, b1)]), ["sent", [], 0], `${st}: 다시 보내지 않는다`);
    assert.deepStrictEqual(plan({ ...b1, k3: "c" }, [prior("B1", "accepted", b1)]), ["added", ["k3"], 0], "늘어난 줄만");
    assert.deepStrictEqual(plan({ ...b1, k3: "c" }, [prior("B1", "accepted", b1), prior("B2", "accepted", { k3: "c" }, "added")]), ["sent", [], 0], "추가분까지 보냈다");
    assert.deepStrictEqual(plan({ ...b1, k3: "c", k4: "d" }, [prior("B1", "accepted", b1), prior("B2", "unknown", { k3: "c" }, "added")]), ["added", ["k4"], 0], "보냈는지 모르는 추가분도 보낸 것으로 친다");
    assert.deepStrictEqual(plan({ k1: "a", k2: "CHANGED" }, [prior("B1", "accepted", b1)]), ["changed", [], 1], "수량이 바뀌었다");
    assert.deepStrictEqual(plan({ k1: "a" }, [prior("B1", "accepted", b1)]), ["changed", [], 1], "줄이 없어졌다");
    assert.deepStrictEqual(plan({ k1: "a", k3: "c" }, [prior("B1", "accepted", b1)]), ["changed", [], 1], "바뀐 것이 있으면 늘어난 줄도 따로 보내지 않는다");
    assert.deepStrictEqual(plan({ k1: "a" }, [prior("B1", "accepted", b1)], true), ["forced", ["k1"], 0]);
    // 다시 보낸 뒤에는 그때의 내용이 기준이다(없어진 줄 때문에 계속 '바뀜'으로 남지 않는다)
    assert.deepStrictEqual(plan({ k1: "a" }, [prior("B1", "accepted", b1), prior("B2", "accepted", { k1: "a" }, "forced")]), ["sent", [], 0]);
    assert.deepStrictEqual(plan({ k1: "a", k5: "e" }, [prior("B1", "accepted", b1), prior("B2", "accepted", { k1: "a" }, "forced")]), ["added", ["k5"], 0]);
    // 나눠 보낸 것(1/2, 2/2) 중 일부만 나갔다: 자동으로 보내지 않는다. 다시 보내기로 전부 나간 뒤에는 정리된다
    const two = (st1, st2) => [prior("B1", st1, b1, "full", { part_no: 1, part_count: 2 }), prior("B1", st2, b1, "full", { part_no: 2, part_count: 2 })];
    assert.deepStrictEqual(plan(b1, two("accepted", "accepted")), ["sent", [], 0]);
    assert.deepStrictEqual(plan(b1, two("accepted", "failed")), ["partial", [], 0]);
    assert.deepStrictEqual(plan(b1, two("failed", "unknown")), ["partial", [], 0]);
    assert.deepStrictEqual(plan(b1, two("failed", "failed")), ["new", ["k1", "k2"], 0]);
    assert.deepStrictEqual(plan(b1, [...two("accepted", "failed"), prior("B2", "accepted", b1, "forced")]), ["sent", [], 0]);
    assert.deepStrictEqual(plan(b1, two("accepted", "failed"), true), ["forced", ["k1", "k2"], 0]);
    // 앞서 보낸 것의 요약
    const p = Confirm.planClient({ basis: b1, priors: [prior("B1", "accepted", b1), { ...prior("B2", "unknown", {}, "added"), id: 7 }], forced: false });
    assert.deepStrictEqual([p.prior.count, p.prior.unknown, p.prior.sending, p.prior.unknown_ids, p.prior.by], [2, 1, 0, [7], "김대표"]);
    assert.strictEqual(Confirm.planClient({ basis: b1, priors: [prior("B1", "failed", b1)], forced: false }).prior, null);
  }
}

(async () => {
  const now = {};
  for (const [name, fn] of Object.entries(CASES)) now[name] = (await fn()).map((c) => ({ client: c.client, text: c.text, pending: c.pending }));
  if (process.argv.includes("--write")) {
    fs.writeFileSync(GOLDEN, JSON.stringify(now, null, 2) + "\n");
    console.log(`확인서 정답 파일을 다시 만들었습니다: ${path.relative(root, GOLDEN)} (경우 ${Object.keys(now).length}개, 확인서 ${Object.values(now).reduce((n, l) => n + l.length, 0)}건)`);
    return;
  }
  const golden = JSON.parse(fs.readFileSync(GOLDEN, "utf8"));
  assert.deepStrictEqual(Object.keys(now), Object.keys(golden), "정답 파일의 경우 목록");
  for (const name of Object.keys(golden)) {
    assert.ok(golden[name].length > 0, `${name}: 확인서가 한 건 이상`);
    assert.deepStrictEqual(now[name], golden[name], `${name}: 확인서 글이 5단계 이전과 같다`);
  }
  await confirmJsTests(golden);
  console.log(`confirm tests OK (확인서 ${Object.values(golden).reduce((n, l) => n + l.length, 0)}건이 이전과 같다)`);
})().catch((e) => { console.error(e); process.exit(1); });
