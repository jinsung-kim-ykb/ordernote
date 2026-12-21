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
  console.log(`confirm tests OK (확인서 ${Object.values(golden).reduce((n, l) => n + l.length, 0)}건이 이전과 같다)`);
})().catch((e) => { console.error(e); process.exit(1); });
