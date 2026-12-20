// 이카운트 서식의 줄을 만드는 규칙(web/ecount.js) 테스트: node web/ecount.test.cjs
//  - 엑셀·붙여넣기용 복사의 줄(rows)이 옮기기 전의 화면이 낸 결과(tests/fixtures/ecount-golden.json)와 글자 하나까지 같다
//  - "이카운트로 보내기"의 묶음(slips): 같은 거래처·같은 납품일 = 한 전표, 이카운트 코드가 없는 거래처·품목의 줄은 빠진다
//  - 서버가 만드는 줄(slipRows)은 같은 줄을 엑셀과 같은 규칙으로 만든다(코드는 사전에서 찾는다)
const fs = require("fs");
const path = require("path");
const assert = require("assert");
const ON = require("./core.js");
const Store = require("./store.js");
const Kakao = require("./kakao.js");
const Ecount = require("./ecount.js");

const golden = JSON.parse(fs.readFileSync(path.join(__dirname, "../tests/fixtures/ecount-golden.json"), "utf8"));

/** 정답 파일에 적어 둔 작업공간을 화면(app.js 의 parseInput → process)과 같은 순서로 다시 읽는다. */
async function resultOf(snapshot) {
  const ws = Store.migrate(JSON.parse(JSON.stringify(snapshot)));
  const parsed = Kakao.parseMessages(ws.session.ordersText, { baseDate: ws.session.baseDate });
  const orders = Kakao.toOrders(parsed.messages, { roles: {}, mergeGapMin: ws.settings.mergeGapMin, clientNameFor: (n) => Store.clientNameFor(ws, n), deliveryDate: ws.session.deliveryDate });
  const catalog = new ON.Catalog(ws.items, ws.clientAliases), history = Store.history(ws);
  const res = await ON.runOrders({ orders, catalog, history, extractor: new ON.RuleExtractor(catalog, history), cache: ws.session.extracted, resolutions: ws.session.resolutions, noDeliveryDays: ws.settings.noDeliveryDays });
  return { ws, res };
}

const tests = [];
const test = (name, fn) => tests.push([name, fn]);

test("엑셀·붙여넣기용 복사의 줄이 옮기기 전과 같다 (정답 파일 A · B)", async () => {
  for (const k of ["A", "B"]) {
    const { ws, res } = await resultOf(golden[k].workspace);
    const rows = Ecount.rows(ON, ws, res);
    assert.deepStrictEqual(rows, golden[k].cells.slice(1), `${k}: 엑셀의 셀(자료형까지)`);
    assert.strictEqual(rows.map((r) => r.map(ON.tsvCell).join("\t")).join("\n"), golden[k].tsv, `${k}: 붙여넣기용 복사`);
    assert.deepStrictEqual(Ecount.HEAD, golden[k].cells[0], `${k}: 머리글`);
  }
});

test("보내기 묶음: 같은 거래처·같은 납품일 = 한 전표, 이카운트 코드가 없는 거래처·품목의 줄은 빠지고 무엇이 빠졌는지 알려 준다", async () => {
  const { ws, res } = await resultOf(golden.B.workspace);
  const ok = res.resolved.filter((r) => r.status === "정상");
  // 기본(erp): 이카운트 코드 칸에 적은 품목만 — 정답 파일 B 에서는 대파(E-V001) 하나뿐이다
  const strict = Ecount.slips(ON, ws, res);
  assert.strictEqual(strict.noWarehouse, false);
  assert.deepStrictEqual(strict.slips.map((s) => [s.date, s.client, s.lines.map((l) => `${l.code} ${l.qty}`).join(",")]),
    [["2026-10-18", "가람식당", "V001 2"], ["2026-10-19", "가람식당", "V001 4"], ["2026-10-18", "모퉁이국밥", "V001 3,V001 2,V001 3"]]);     // 같은 품목이 여러 줄이어도 합치지 않는다(엑셀과 같다)
  assert.strictEqual(strict.slips.reduce((n, s) => n + s.lines.length, 0) + strict.excluded.length, ok.length, "보내는 줄 + 빠진 줄 = 정상 줄 전부");
  assert.ok(strict.excluded.some((x) => x.why === "client_code" && x.client === "솔밭분식"));
  assert.ok(strict.excluded.some((x) => x.why === "item_code" && x.client === "가람식당" && x.code === "V003"));
  assert.ok(!strict.excluded.some((x) => x.why === "item_code" && x.client === "솔밭분식"), "거래처코드가 없으면 거래처 쪽 이유로 한 번만 센다");
  // item: 엑셀과 같이 품목코드를 대신 쓴다 → 거래처코드가 있는 두 곳의 줄은 전부 들어간다
  const loose = Ecount.slips(ON, ws, res, { itemCodeMode: "item" });
  assert.ok(loose.excluded.every((x) => x.why === "client_code"));
  assert.deepStrictEqual(loose.slips.map((s) => [s.date, s.client, s.lines.length]), [["2026-10-18", "가람식당", 8], ["2026-10-19", "가람식당", 2], ["2026-10-18", "모퉁이국밥", 11]]);
  assert.ok(loose.slips.every((s) => s.lines.every((l) => typeof l.qty === "number" && l.qty > 0 && typeof l.note === "string" && l.note.length <= Ecount.MAX_NOTE)));
  // 화면이 "확정한 뒤에 들어온 줄"을 빼는 데 쓰는 skip: 그 줄은 다른 이유보다 먼저 '확정 전'으로 빠진다
  const late = Ecount.slips(ON, ws, res, { itemCodeMode: "item", skip: (r) => r.order.거래처 === "가람식당" && r.line.납품일 === "2026-10-19" });
  assert.deepStrictEqual(late.slips.map((s) => [s.date, s.client, s.lines.length]), [["2026-10-18", "가람식당", 8], ["2026-10-18", "모퉁이국밥", 11]]);
  assert.deepStrictEqual(late.excluded.filter((x) => x.why === "unconfirmed").map((x) => [x.client, x.date, x.code, x.qty]), [["가람식당", "2026-10-19", "V001", 4], ["가람식당", "2026-10-19", "V003", 2]]);
  // 출하창고가 없으면 알려 준다
  assert.strictEqual(Ecount.slips(ON, (await resultOf(golden.A.workspace)).ws, res).noWarehouse, true);
});

test("서버가 만드는 줄은 엑셀의 같은 줄과 같다(순번만 전표마다 새로 매긴다). 코드는 사전에서 찾고, 없으면 만들지 않는다", async () => {
  const { ws, res } = await resultOf(golden.B.workspace);
  const { slips } = Ecount.slips(ON, ws, res, { itemCodeMode: "item" });
  const excel = Ecount.rows(ON, ws, res);
  const sent = slips.map((s, i) => Ecount.slipRows(ON, ws, s, i + 1, { itemCodeMode: "item" }));
  assert.ok(sent.every((x) => !x.error));
  const strip = (r) => r.filter((_, i) => i !== 1).join("\t");          // 순번(둘째 칸)만 빼고 비교
  const fromExcel = excel.filter((r) => r[2] !== "").map(strip).sort();
  assert.deepStrictEqual(sent.flatMap((x) => x.rows).map(strip).sort(), fromExcel, "거래처코드가 있는 줄은 엑셀과 API 가 같은 줄을 만든다");
  assert.deepStrictEqual(sent.map((x) => [...new Set(x.rows.map((r) => r[1]))]), [[1], [2], [3]], "전표마다 순번 하나");
  assert.deepStrictEqual(sent[0].lines[0], { code: "V001", prod_cd: "E-V001", name: "대파", spec: "1단", qty: "2", note: "대파 2단" });
  // 사전에 없는 품목·거래처, 이카운트 코드가 없는 거래처·품목(erp 방식), 출하창고 없음
  const slip = (client, code) => ({ date: "2026-10-18", client, lines: [{ code, qty: 1, note: "" }] });
  assert.deepStrictEqual(Ecount.slipRows(ON, ws, slip("없는거래처", "V001"), 1), { error: "unknown_client" });
  assert.deepStrictEqual(Ecount.slipRows(ON, ws, slip("__proto__", "V001"), 1), { error: "unknown_client" });
  assert.deepStrictEqual(Ecount.slipRows(ON, ws, slip("솔밭분식", "V001"), 1), { error: "client_code" });
  assert.deepStrictEqual(Ecount.slipRows(ON, ws, slip("가람식당", "X999"), 1), { error: "unknown_item", code: "X999" });
  assert.deepStrictEqual(Ecount.slipRows(ON, ws, slip("가람식당", "V003"), 1), { error: "item_code", code: "V003" });
  assert.ok(Ecount.slipRows(ON, ws, slip("가람식당", "V003"), 1, { itemCodeMode: "item" }).rows);
  ws.settings.warehouse = " ";
  assert.deepStrictEqual(Ecount.slipRows(ON, ws, slip("가람식당", "V001"), 1), { error: "warehouse" });
});

(async () => {
  let failed = 0;
  for (const [name, fn] of tests) {
    try { await fn(); console.log(`  ✓ ${name}`); }
    catch (e) { failed++; console.error(`  ✗ ${name}\n    ${String(e && e.stack || e).split("\n").slice(0, 12).join("\n    ")}`); }
  }
  console.log(failed ? `\n${failed}개 실패` : `\n이카운트 서식 테스트 ${tests.length}개 통과`);
  process.exit(failed ? 1 : 0);
})();
