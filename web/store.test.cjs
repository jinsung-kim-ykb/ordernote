// 작업공간·카톡 파서·담당자 확인 흐름 회귀 테스트: node web/store.test.cjs
const fs = require("fs");
const path = require("path");
const assert = require("assert");
const ON = require("./core.js");
const Store = require("./store.js");
const Kakao = require("./kakao.js");

const root = path.join(__dirname, "..");
const read = (p) => fs.readFileSync(path.join(root, p), "utf8");
const sample = { items: read("data/items.csv"), history: read("data/history.json"), orders: read("input/orders.txt"), expected: read("data/expected.json") };

function memStorage() {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) };
}

(async () => {
  // --- 1. 샘플 로드 + 기본 형식 파싱 → 처리 (기존 데모와 동일 결과)
  const ws = Store.loadSample(Store.blank(), sample);
  assert.strictEqual(ws.items.length, 50);
  const parsed = Kakao.parseMessages(ws.session.ordersText);
  assert.deepStrictEqual(parsed.formats, ["ours"]);
  assert.strictEqual(parsed.messages.length, 20);
  const orders = Kakao.toOrders(parsed.messages, { mergeGapMin: 0 });
  assert.strictEqual(orders.length, 20);
  assert.strictEqual(orders[3].본문.split("\n").length, 5, "여러 줄 본문 유지");
  const catalog = new ON.Catalog(ws.items);
  // 규칙 엔진은 캐시하지 않으므로, 캐시 동작은 AI 흉내(cacheKey 있는 추출기)로 검증한다
  const aiLike = (cat, hist) => Object.assign(new ON.RuleExtractor(cat, hist), { cacheKey: "ai-test" });
  const run1 = await ON.runOrders({ orders, catalog, history: Store.history(ws), extractor: aiLike(catalog, Store.history(ws)), cache: ws.session.extracted, resolutions: ws.session.resolutions });
  const ev = ON.evaluate(run1.resolved, run1.orders, JSON.parse(sample.expected));
  assert.deepStrictEqual([ev.wrong.length, ev.missed.length, ev.pendingDiff.length], [0, 0, 0], JSON.stringify(ev));
  assert.strictEqual(run1.summary.pendingLines, 6);
  assert.strictEqual(Object.keys(ws.session.extracted).length, 20, "추출 결과 캐시");
  // 샘플(2026-10-17 저녁 주문)은 언제 돌려도 다음 날 납품이다 — 납품일은 오늘 날짜가 아니라 주문의 날짜로 정해진다
  assert.strictEqual(run1.mainDate, "2026-10-18");
  assert.ok(run1.resolved.every((r) => r.line.납품일 === "2026-10-18"), "샘플 20건의 모든 줄이 수신일 다음 날");

  // --- 2. 담당자 확인: '고추 한봉' → 청양고추 1봉... 단위는 kg 마스터이므로 1kg 로 입력, 별칭 학습
  const gochu = run1.resolved.find((r) => r.line.품목명_원문 === "고추");
  assert.ok(gochu && gochu.status === "확인필요");
  ws.session.resolutions[gochu.key] = { code: "V012", qty: 1, learned: true };
  const learn = Store.learnAlias(ws, "V012", "고추", { client: "해오름횟집" });
  assert.ok(learn.ok, JSON.stringify(learn));
  // 같은 표현을 다른 품목에 학습시키려 하면 거부
  assert.strictEqual(Store.learnAlias(ws, "V013", "고추").ok, false);
  // 단위 환산 학습: 고춧가루 2근 → 1봉으로 처리하기로 함 (1근 = 0.5봉)
  const gochugaru = run1.resolved.find((r) => r.line.품목명_원문 === "고춧가루" && r.status === "확인필요");
  ws.session.resolutions[gochugaru.key] = { code: "P006", qty: 1 };
  Store.learnConversion(ws, "P006", "근", 0.5);
  // 제외: '떡볶이떡' 은 취급 안 함
  const tteok = run1.resolved.find((r) => r.line.품목명_원문 === "떡볶이떡");
  ws.session.resolutions[tteok.key] = { dismissed: true };

  const catalog2 = new ON.Catalog(ws.items);
  const run2 = await ON.runOrders({ orders, catalog: catalog2, history: Store.history(ws), extractor: aiLike(catalog2, Store.history(ws)), cache: ws.session.extracted, resolutions: ws.session.resolutions });
  assert.strictEqual(run2.summary.cachedOrders, 20, "LLM 캐시 재사용");
  assert.strictEqual(run2.summary.pendingLines, 3, "6 → 3 (확인 2 + 제외 1)");
  assert.strictEqual(run2.summary.excludedLines, 1);
  assert.strictEqual(run2.summary.resolvedLines, 2);
  const g2 = run2.resolved.find((r) => r.key === gochu.key);
  assert.strictEqual(g2.status, "정상");
  assert.strictEqual(g2.사유, "담당자 확인");
  // 다음날 같은 표현 '고추' 는 별칭으로 자동 매칭된다
  assert.strictEqual(catalog2.match("고추").item.품목코드, "V012");
  // 환산 학습 반영: '고춧가루 2근' 을 새로 처리하면 1봉
  assert.strictEqual(ON.convert(2, "근", catalog2.byCode.get("P006")), 1);

  // --- 3. 확정 → 직전 주문 갱신, 기록 추가. 다음날 '어제 거 그대로' 가 새 직전 주문을 쓴다
  const rec = Store.confirmDay(ws, run2);
  assert.strictEqual(rec.주문, 20);
  assert.strictEqual(ws.days.length, 1);
  const onDal = ws.clients["온달고깃집"].직전주문;
  assert.strictEqual(onDal.M001, 15, "삼겹 15kg 가 직전 주문이 됨");
  assert.strictEqual(onDal.M008, 5);
  assert.ok(!ws.clients["봄내닭갈비"].직전주문.V999);
  // 확정한 뒤 같은 배치를 다시 읽어도 '어제 거 그대로'는 확정 전의 직전 주문(샘플 history)을 가리킨다 — 오늘 주문 자신이 아니라
  assert.strictEqual(Store.history(ws)["온달고깃집"].M001, JSON.parse(sample.history)["온달고깃집"]["품목"].M001, "확정 후에도 이전 직전 주문을 참조");
  assert.strictEqual(ws.clients["온달고깃집"].이전주문일, JSON.parse(sample.history)["온달고깃집"]["주문일"]);
  Store.confirmDay(ws, run2); // 같은 날 다시 확정해도 이전 주문이 밀려나지 않는다
  assert.strictEqual(Store.history(ws)["온달고깃집"].M001, JSON.parse(sample.history)["온달고깃집"]["품목"].M001);
  assert.ok(!Store.importJson(Store.exportJson(ws)).clients["온달고깃집"].이전주문.V999 && Store.importJson(Store.exportJson(ws)).clients["온달고깃집"].이전주문일, "백업을 거쳐도 이전 주문이 남는다");
  Store.newDay(ws);
  assert.strictEqual(Store.history(ws)["온달고깃집"].M001, 15, "새 날에는 오늘 확정분이 직전 주문");
  const next = Kakao.toOrders(Kakao.parseMessages("[온달고깃집] [2026-10-18 20:00]\n어제 거 그대로요\n---\n").messages);
  const run3 = await ON.runOrders({ orders: next, catalog: catalog2, history: Store.history(ws), extractor: new ON.RuleExtractor(catalog2, Store.history(ws)) });
  assert.ok(run3.resolved.some((r) => r.item && r.item.품목코드 === "M008" && r.수량 === 5), "차돌 5kg 가 직전 주문에서 복사됨");
  assert.strictEqual(run3.mainDate, "2026-10-19");

  // --- 4. 저장/불러오기/백업
  const st = memStorage();
  assert.ok(Store.save(ws, st));
  const back = Store.load(st);
  assert.strictEqual(back.items.find((i) => i.품목코드 === "V012").별칭.includes("고추"), true);
  const imported = Store.importJson(Store.exportJson(ws));
  assert.strictEqual(imported.days.length, 1);
  assert.throws(() => Store.importJson("{}"));

  // --- 5. 카톡 내보내기 형식들
  const android = `가람식당 님과 카카오톡 대화
저장한 날짜 : 2026-10-18 09:12

2026년 10월 17일 오후 8:12, 가람식당 : 사장님 어제 거 그대로 부탁드려요
2026년 10월 17일 오후 8:13, 새벽들유통 : 네 사장님~
2026년 10월 17일 오후 8:15, 가람식당 : 아 그리고
대파 2단 추가요
2026년 10월 17일 오후 8:16, 가람식당 : 이모티콘
2026년 10월 17일 오후 9:40, 가람식당 : 사진
2026년 10월 17일 오후 9:41, 가람식당 : 이것도요
`;
  const pa = Kakao.parseMessages(android);
  assert.deepStrictEqual(pa.formats, ["android"]);
  assert.strictEqual(pa.partner, "가람식당");
  assert.strictEqual(pa.messages.length, 5, "이모티콘 제거");
  assert.strictEqual(pa.messages[2].text, "아 그리고\n대파 2단 추가요");
  const oa = Kakao.toOrders(pa.messages, { roles: { 새벽들유통: "me" }, mergeGapMin: 10 });
  assert.strictEqual(oa.length, 2, "20:12+20:15 병합, 21:40 별도");
  assert.strictEqual(oa[0].본문, "사장님 어제 거 그대로 부탁드려요\n아 그리고\n대파 2단 추가요");
  assert.strictEqual(oa[0].수신시각.text, "2026-10-17 20:12");
  assert.strictEqual(oa[1].본문, "(사진)\n이것도요");

  const pc = `모퉁이국밥 님과 카카오톡 대화
저장한 날짜 : 2026-10-18 오전 9:00

--------------- 2026년 10월 17일 금요일 ---------------
[모퉁이국밥] [오후 8:25] 사장님 내일 대파 3단 무 4개 보내주이소
[새벽들유통] [오후 8:26] 넵
--------------- 2026년 10월 18일 토요일 ---------------
[모퉁이국밥] [오전 12:05] 양지 5키로도요
`;
  const pp = Kakao.parseMessages(pc);
  assert.deepStrictEqual(pp.formats, ["pc"]);
  const op = Kakao.toOrders(pp.messages, { roles: { 새벽들유통: "me" } });
  assert.strictEqual(op.length, 2);
  assert.strictEqual(op[1].수신시각.text, "2026-10-18 00:05", "오전 12시 = 0시, 날짜 구분선 반영");

  const ios = `2026. 10. 17. 오후 8:40, 온달고깃집 : 삼겹 15키로
2026. 10. 17. 20:41, 온달고깃집 : 목살 8키로
`;
  const pi = Kakao.parseMessages(ios);
  assert.deepStrictEqual(pi.formats, ["ios"]);
  assert.strictEqual(Kakao.toOrders(pi.messages).length, 1);

  const copy = `[솔밭분식] [오후 9:40] 콩나무 3봉이랑 대파 한단
[솔밭분식] [오후 9:41] 양배추 2통요`;
  const pcp = Kakao.parseMessages(copy, { baseDate: "2026-10-17" });
  assert.deepStrictEqual(pcp.formats, ["copy"]);
  assert.strictEqual(Kakao.toOrders(pcp.messages)[0].수신시각.text, "2026-10-17 21:40");
  assert.ok(Kakao.parseMessages(copy).formats.includes("copy-nodate"));

  // --- 6. 검증된 실제 내보내기 모양: 안드로이드 날짜 표시줄·시스템 줄, 아이폰 첫 줄·시스템 줄, 맥 CSV, 중복 제거
  const android2 = `\uFEFF가람식당 님과 카카오톡 대화
저장한 날짜 : 2026년 10월 20일 오전 10:12


2026년 10월 17일 오후 8:12
2026년 10월 17일 오후 8:12, 가람식당 : 사장님 내일 쌀 20kg 2포 부탁드려요
2026년 10월 17일 오후 8:12, 가람식당 : 이모티콘
2026년 10월 17일 오후 8:13, 김진성 : 네 알겠습니다
내일 오전 중 배송할게요
2026년 10월 17일 오후 8:14, 가람식당 : 사진
2026년 10월 17일 오후 8:16, 김진성 : 보이스톡 해요
2026년 10월 17일 오후 8:19, 김진성 : 보이스톡 종료 02:52

2026년 10월 18일 오전 9:01
2026년 10월 18일 오전 9:30, 가람식당 : 삭제된 메시지입니다.
2026년 10월 18일 오전 9:31, 가람식당님이 박민수님을 초대했습니다.
2026년 10월 18일 오전 9:32, 박민수 : 안녕하세요
2026년 10월 18일 오전 9:33, 박민수 : 
`;
  const a2 = Kakao.parseMessages(android2);
  assert.deepStrictEqual(a2.formats, ["android"]);
  assert.strictEqual(a2.partner, "가람식당");
  assert.deepStrictEqual(a2.messages.map((m) => `${m.sender}|${m.time.text}|${m.text}`), [
    "가람식당|2026-10-17 20:12|사장님 내일 쌀 20kg 2포 부탁드려요",
    "김진성|2026-10-17 20:13|네 알겠습니다\n내일 오전 중 배송할게요",
    "가람식당|2026-10-17 20:14|사진",
    "박민수|2026-10-18 09:32|안녕하세요",
  ]);
  // 같은 방을 두 번 붙여넣으면 중복 제거
  const twice = Kakao.parseMessages(android2 + "\n" + android2.replace(/^\uFEFF/, ""));
  assert.strictEqual(twice.messages.length, 4);
  assert.ok(twice.duplicates >= 4);

  const ios2 = `\uFEFFTalk_2026.10.20 10:12-1.txt
저장한 날짜 : 2026. 10. 20. 오전 10:12



2026년 10월 17일 금요일
2026. 10. 17. 오후 8:40, 온달고깃집 : 삼겹 15키로
목살 8키로
2026. 10. 17. 오후 8:41, 온달고깃집 : 이모티콘 
2026. 10. 17. 오후 8:42: 온달고깃집님이 들어왔습니다.
2026. 10. 17. 오후 8:43, 온달고깃집 : 이모티콘 어서오세요
`;
  const i2 = Kakao.parseMessages(ios2);
  assert.deepStrictEqual(i2.formats, ["ios"]);
  assert.deepStrictEqual(i2.messages.map((m) => m.text), ["삼겹 15키로\n목살 8키로", "이모티콘 어서오세요"]);

  const pc2 = `가람식당 님과 카카오톡 대화
저장한 날짜 : 2026-10-20 10:12:34

--------------- 2026년 10월 17일 금요일 ---------------
[가람식당] [오후 8:12] 사장님 내일 쌀 20kg 2포 부탁드려요
[가람식당] [오후 8:15] 사진 3장
[가람식당] [오후 8:18] 20,000원을 보냈어요.
송금 받기 전까지 내역 상세화면에서 취소할 수 있어요.
[김진성] [오후 8:20] 20,000원 받기 완료!
※ (안내) 받은 분은 계좌송금도 무료로 이용할 수 있어요. (3분이면 완료)
박민수님이 들어왔습니다.
[가람식당] [오후 8:30] 그리고 대파도 2단
`;
  const p2 = Kakao.parseMessages(pc2);
  assert.deepStrictEqual(p2.messages.map((m) => m.text), ["사장님 내일 쌀 20kg 2포 부탁드려요", "사진 3장", "그리고 대파도 2단"]);
  const po = Kakao.toOrders(p2.messages, { roles: { 김진성: "me" }, mergeGapMin: 30 });
  assert.strictEqual(po.length, 1);
  assert.strictEqual(po[0].본문, "사장님 내일 쌀 20kg 2포 부탁드려요\n(사진 3장)\n그리고 대파도 2단");

  const mac = `\uFEFFDate,User,Message
2026-10-17 20:12:05,"가람식당","사장님 내일 쌀 20kg 2포 부탁드려요"
2026-10-17 20:12:40,"가람식당","이모티콘"
2026-10-17 20:13:11,"김진성","네 알겠습니다
내일 오전 중 배송할게요"
2026-10-17 20:17:00,"가람식당","""르뽀숑"" 이라는 데야"
`;
  const m2 = Kakao.parseMessages(mac);
  assert.deepStrictEqual(m2.formats, ["mac"]);
  assert.deepStrictEqual(m2.messages.map((m) => m.text), ["사장님 내일 쌀 20kg 2포 부탁드려요", "네 알겠습니다\n내일 오전 중 배송할게요", '"르뽀숑" 이라는 데야']);

  // --- 7. 수정·취소 표현은 자동 확정하지 않고 묻는다 / '반' 수량 / 거래처별 별칭
  const edit = Kakao.toOrders(Kakao.parseMessages("[온달고깃집] [2026-10-18 20:00]\n삼겹 10키로 말고 15키로요\n---\n[해오름횟집] [2026-10-18 20:01]\n부추 한단 반\n---\n").messages);
  const run4 = await ON.runOrders({ orders: edit, catalog: catalog2, history: {}, extractor: new ON.RuleExtractor(catalog2, {}) });
  const sam = run4.resolved.find((r) => r.order.거래처 === "온달고깃집");
  assert.strictEqual(sam.status, "확인필요");
  assert.ok(/수정·취소/.test(sam.사유), sam.사유);
  assert.strictEqual(sam.수량, 15, "마지막 수량으로 채워 두고 묻는다");
  const buchu = run4.resolved.find((r) => r.order.거래처 === "해오름횟집");
  assert.strictEqual(buchu.수량, 1.5);
  const ws2 = Store.migrate(JSON.parse(Store.exportJson(ws)));
  assert.ok(Store.learnAlias(ws2, "V002", "파", { client: "해오름횟집", clientOnly: true }).ok);
  const cat3 = new ON.Catalog(ws2.items, ws2.clientAliases);
  assert.strictEqual(cat3.match("파", "해오름횟집").item.품목코드, "V002", "횟집의 '파'는 쪽파");
  assert.strictEqual(cat3.match("파", "가람식당").item.품목코드, "V001", "다른 곳의 '파'는 대파(전체 별칭)");
  // 열 이름이 다른 CSV(이카운트 품목 내보내기 모양)도 읽는다
  const ws3 = Store.blank();
  const r3 = Store.importItemsCsv(ws3, "품목코드,품명,규격명,기본단위\nA1,대파,1단,단\nA2,\"양파, 햇\",15kg,망\n");
  assert.strictEqual(r3.added, 2);
  assert.strictEqual(ws3.items[1].품목명, "양파, 햇");

  // --- 8. 검토에서 나온 것들
  const cat4 = new ON.Catalog(ws2.items, ws2.clientAliases);
  const rx = async (text, hist = {}) => ON.runOrders({ orders: Kakao.toOrders(Kakao.parseMessages(text).messages), catalog: cat4, history: hist, extractor: new ON.RuleExtractor(cat4, hist) });
  // 소수점 수량이 사라지지 않는다
  let r = await rx("[가람식당] [2026-10-20 20:00]\n삼겹살 1.5키로 양파 2망\n---\n");
  assert.deepStrictEqual(r.resolved.map((x) => [x.item?.품목코드, x.수량]), [["M001", 1.5], ["V003", 2]]);
  // 모르는 단위·표현은 버리지 않고 묻는다
  r = await rx("[가람식당] [2026-10-20 20:00]\n순대 10줄 대파 2단 내일 10시 전에요\n---\n");
  assert.ok(r.resolved.some((x) => x.status === "확인필요" && /순대 10줄/.test(ON.rawText(x))), "순대 10줄 → 확인");
  assert.ok(!r.resolved.some((x) => /10시/.test(x.line.품목명_원문)), "시각 표현은 묻지 않음");
  // 나중 메시지 "아까 양파 빼주세요" 는 앞 주문의 양파 줄을 묻는다
  r = await rx("[가람식당] [2026-10-20 20:00]\n대파 3단 양파 1망\n---\n[가람식당] [2026-10-20 20:40]\n아까 양파 빼주세요\n---\n");
  const onion = r.resolved.find((x) => x.item?.품목코드 === "V003");
  assert.strictEqual(onion.status, "확인필요"); assert.ok(/취소\/변경/.test(onion.사유), onion.사유);
  assert.ok(!r.resolved.some((x) => x.key.endsWith("#empty")), "취소 메시지 자체는 빈 줄로 남지 않음");
  assert.strictEqual(r.resolved.find((x) => x.item?.품목코드 === "V001").status, "정상");
  // 휴무 안내는 그 거래처 줄 전부를 묻는다
  r = await rx("[가람식당] [2026-10-20 18:00]\n대파 3단\n---\n[가람식당] [2026-10-20 21:00]\n저희 내일 휴무예요 목요일에 넣어주세요\n---\n");
  assert.ok(r.resolved.filter((x) => x.order.거래처 === "가람식당").every((x) => x.status === "확인필요"), "휴무 → 전부 확인");
  // '지난번에 온 깻잎 상태가' 는 직전 주문 복사가 아니다
  r = await rx("[가람식당] [2026-10-20 18:00]\n이거 지난번에 온 깻잎 상태가 이래요 ㅠㅠ\n---\n", { 가람식당: { V001: 2 } });
  assert.ok(!r.resolved.some((x) => x.item?.품목코드 === "V001"), "직전 주문을 복사하지 않음");
  // 확인서: 자리표시 줄 제외, 환산한 줄은 고객 표현 병기
  const dict = ws2.items.find((i) => i.품목코드 === "V007"); dict.환산 = { 박스: 20 };
  const cat5 = new ON.Catalog(ws2.items);
  r = await ON.runOrders({ orders: Kakao.toOrders(Kakao.parseMessages("[가람식당] [2026-10-20 18:00]\n무 반 박스\n---\n[솔밭분식] [2026-10-20 18:10]\n(사진)\n---\n").messages), catalog: cat5, history: {}, extractor: new ON.RuleExtractor(cat5, {}) });
  const conf = ON.confirmations(r.resolved);
  assert.ok(conf.find((c) => c.client === "가람식당").text.includes("무 10개(0.5박스)"), conf[0].text);
  assert.ok(!conf.find((c) => c.client === "솔밭분식").text.includes("(사진)"), "자리표시는 확인서에 안 나감");
  assert.strictEqual(r.resolved.find((x) => x.order.거래처 === "솔밭분식").사유, "사진 주문 — 내용을 보고 직접 입력");
  // 악의적인 백업: 숫자 자리에 글, 모르는 키, 프로토타입 키 → 전부 정규화
  const hostile = JSON.stringify({ items: [{ 품목코드: "V001", 품목명: "대파", 단위: "단" }], clients: { 가람식당: { 주문횟수: "<img src=x onerror=alert(1)>", 직전주문: { V001: "2", __proto__: { x: 1 } } } },
    days: [{ 납품일: "2026-10-02", 주문: "<b>", 라인: 3, 자동: 2, 확인: 1 }], settings: { beforeMinutes: "<x>", apiKey: "sk-ant-secret", rememberKey: true }, evil: 1, session: { resolutions: null, sent: { 가람식당: true } } });
  const hw = Store.importJson(hostile);
  assert.strictEqual(hw.clients["가람식당"].주문횟수, 0);
  assert.strictEqual(hw.days[0].주문, 0);
  assert.strictEqual(hw.settings.beforeMinutes, 0);
  assert.strictEqual(hw.settings.apiKey, "", "가져온 백업의 키는 버림");
  assert.ok(!("evil" in hw));
  assert.deepStrictEqual(hw.session.resolutions, {});
  assert.ok(!Object.prototype.x, "프로토타입 오염 없음");
  // 백업에는 키가 들어가지 않는다
  ws.settings.apiKey = "sk-ant-secret"; ws.settings.rememberKey = true;
  assert.ok(!Store.exportJson(ws).includes("sk-ant-secret"));
  // 거래처 이름 변경 → 담당자 결정 키 이전
  const wsr = Store.importJson(Store.exportJson(ws));
  wsr.session.resolutions["해오름횟집|2026-10-17 21:47#abc"] = { code: "V012", qty: 1 };
  wsr.session.sent["해오름횟집"] = "h1";
  Store.renameClient(wsr, "해오름횟집", "해오름 횟집(본점)");
  assert.strictEqual(wsr.session.sent["해오름 횟집(본점)"], "h1");
  assert.ok(Object.keys(wsr.session.resolutions).some((k) => k.startsWith("해오름 횟집(본점)|")));
  assert.ok(!Object.keys(wsr.session.resolutions).some((k) => k.startsWith("해오름횟집|")));
  // --- 거래처 휴대폰 번호(5단계: 확인서 알림톡을 받을 번호)
  {
    // 형식: 숫자만 남긴다. 휴대폰 번호가 아니면 받지 않는다
    for (const [input, want] of [["010-1234-5678", "01012345678"], [" 010 1234 5678 ", "01012345678"], ["01012345678", "01012345678"], ["010.1234.5678", "01012345678"],
      ["+82 10-1234-5678", "01012345678"], ["+82 (0)10-1234-5678", "01012345678"], ["011-123-4567", "0111234567"], ["016-1234-5678", "01612345678"],
      ["02-930-2266", ""], ["031-123-4567", ""], ["1588-0000", ""], ["010-1234-567", ""], ["010-1234-56789", ""], ["015-1234-5678", ""], ["010-1234-5678 사장님", ""],
      ["0101234567a", ""], ["82-10-1234-5678", ""], ["", ""], ["   ", ""], [null, ""], [undefined, ""], [1012345678, ""], [{ a: 1 }, ""], [["01012345678"], ""], ["<img src=x>", ""], ["0".repeat(40), ""]]) {
      assert.strictEqual(Store.normalizePhone(input), want, `normalizePhone(${JSON.stringify(input)})`);
    }
    assert.strictEqual(Store.formatPhone("01012345678"), "010-1234-5678");
    assert.strictEqual(Store.formatPhone("0111234567"), "011-123-4567");
    assert.strictEqual(Store.formatPhone("02-930-2266"), "");
    // 옛 데이터(번호 칸이 없던 때 저장한 작업공간)를 그대로 받아들인다: 4단계에서 적어 둔 작업공간 둘이 migrate 를 거쳐도 달라지지 않는다
    const old = JSON.parse(read("tests/fixtures/ecount-golden.json"));
    for (const k of ["A", "B"]) {
      const snap = old[k].workspace;
      const m = Store.migrate(JSON.parse(JSON.stringify(snap)));
      assert.deepStrictEqual(JSON.parse(JSON.stringify({ ...m, session: { ...m.session, ordersText: "" } })), { ...snap, session: { ...snap.session, ordersText: "" } }, `${k}: 옛 작업공간이 그대로다(오늘 작업의 글은 아래에서 따로 본다)`);
      assert.strictEqual(m.session.ordersText, snap.session.ordersText.trim(), `${k}: 오늘 작업의 글(앞뒤 빈칸만 다듬는 것은 예전과 같다)`);
      assert.ok(Object.values(m.clients).every((c) => !("휴대폰" in c)), `${k}: 번호가 없던 거래처에 빈 칸을 만들지 않는다`);
      assert.deepStrictEqual(Object.keys(m.clients), Object.keys(snap.clients), `${k}: 거래처가 하나도 빠지지 않는다`);
      assert.deepStrictEqual(Store.migrate(JSON.parse(JSON.stringify(m))), m, `${k}: 다시 읽어도 같다`);
    }
    // 번호를 넣은 거래처: 저장·백업·서버용 나누기를 거쳐도 남고, 숫자만 남는다. 틀린 번호·이상한 값은 버리되 거래처의 다른 값은 그대로 둔다
    const wp = Store.migrate(JSON.parse(JSON.stringify(old.B.workspace)));
    const before = JSON.parse(JSON.stringify(wp.clients));
    wp.clients["가람식당"].휴대폰 = "010-0000-0001";
    wp.clients["모퉁이국밥"].휴대폰 = "02-000-0000";              // 일반 전화: 버린다
    wp.clients["솔밭분식"].휴대폰 = { toString: () => "01000000003" };   // 글자가 아닌 값: 버린다
    const back = Store.importJson(Store.exportJson(wp));
    assert.strictEqual(back.clients["가람식당"].휴대폰, "01000000001");
    assert.ok(!("휴대폰" in back.clients["모퉁이국밥"]) && !("휴대폰" in back.clients["솔밭분식"]));
    for (const n of Object.keys(before)) { const { 휴대폰: _p, ...rest } = back.clients[n]; assert.deepStrictEqual(rest, before[n], `${n}: 번호 말고는 그대로`); }
    const split = Store.splitWorkspace(back);
    assert.strictEqual(Store.joinWorkspace(split.durable, split.session).clients["가람식당"].휴대폰, "01000000001", "서버에 저장했다 읽어도 남는다");
    // 거래처 이름을 바꿔도 번호가 따라간다. 새로 생긴 거래처에는 번호 칸이 없다
    Store.renameClient(back, "가람식당", "가람식당 본점");
    assert.strictEqual(back.clients["가람식당 본점"].휴대폰, "01000000001");
    assert.ok(!("휴대폰" in Store.ensureClient(back, "처음 온 집")));
  }
  // 오늘 날짜는 현지 기준
  assert.strictEqual(Store.today(), (() => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; })());
  // 한 줄 형식, 같은 방 두 번 붙여넣기 = 방 1개
  const one = Kakao.parseMessages("[가람식당] [2026-10-20 20:00] 대파 2단\n양파 1망\n");
  assert.strictEqual(one.messages[0].text, "대파 2단\n양파 1망");
  assert.strictEqual(Kakao.parseMessages(android2 + "\n" + android2.replace(/^\uFEFF/, "")).rooms, 1);
  // 프로토타입 이름이 품목명·발신자로 들어와도 멈추지 않는다
  r = await rx("[constructor] [2026-10-20 20:00]\nconstructor 2키로 toString 1단\n---\n");
  assert.strictEqual(r.resolved.length, 2);
  assert.ok(r.resolved.every((x) => x.status === "확인필요"));
  // 수식 주입 방지
  assert.strictEqual(ON.csvCell("=1+1"), "'=1+1"); assert.strictEqual(ON.csvCell("-1+cmd"), "'-1+cmd"); assert.strictEqual(ON.csvCell("-1.5"), "-1.5"); assert.strictEqual(ON.tsvCell("@x\ty"), "'@x y");
  // 엉뚱한 AI 출력은 확인필요로
  const v = ON.validateExtracted({ lines: [{ 품목명_원문: "대파\u0007", 수량: 1e308, 납품일: "9999-99-99", 확신도: 0.95 }] }).lines[0];
  assert.strictEqual(v.수량, null); assert.strictEqual(v.납품일, null); assert.strictEqual(v.품목명_원문, "대파"); assert.ok(v.확신도 <= 0.3);
  // 납품일 범위(두 달)의 기준은 '지금'이 아니라 그 주문의 날짜다: 기본 납품일, 없으면 수신일
  {
    const old = ON.parseOrders("[가람식당] [2026-10-17 20:00]\n대파 2단\n---\n")[0];
    const day = (d, order) => ON.validateExtracted({ lines: [{ 품목명_원문: "대파", 수량: 1, 납품일: d, 확신도: 0.9 }] }, order).lines[0].납품일;
    assert.strictEqual(day("2026-10-19", old), "2026-10-19");
    assert.strictEqual(day("2026-12-16", old), "2026-12-16", "수신일에서 60일까지");
    assert.strictEqual(day("2026-12-17", old), null, "61일부터는 오류로 본다");
    assert.strictEqual(day("2026-08-17", old), null, "앞쪽으로도 두 달");
    assert.strictEqual(day("2027-10-18", old), null);
    assert.strictEqual(day("2026-02-30", old), null, "없는 날짜");
    const withBase = { ...old, 납품일기본: "2027-03-02" };
    assert.strictEqual(day("2027-03-03", withBase), "2027-03-03", "기본 납품일이 있으면 그 날짜가 기준");
    assert.strictEqual(day("2026-10-19", withBase), null);
    assert.strictEqual(day("2026-10-19"), "2026-10-19", "주문을 안 넘기면 형식만 본다");
    // '모레' 주문은 말 그대로 수신일 +2일 — 기본 납품일(화면의 납품일 입력란)이 며칠이든 수신일 기준. 시계를 몇 년 뒤로 돌려도 같다
    // 2026-10-17 은 토요일: 10/18(일) · 10/19(월) · 10/20(화)
    const realNow = Date.now;
    try {
      for (const fake of [realNow(), Date.UTC(2026, 9, 17, 12), Date.UTC(2031, 0, 1)]) {
        Date.now = () => fake;
        const cat = new ON.Catalog(ws.items);
        const run = async (text, base, more = {}) => (await ON.runOrders({ orders: Kakao.toOrders(Kakao.parseMessages(text).messages, { deliveryDate: base }), catalog: cat, history: {}, extractor: new ON.RuleExtractor(cat, more.history || {}), ...more }));
        const view = (res) => res.resolved.map((x) => [x.line.납품일, x.status]);
        const two = "[가람식당] [2026-10-17 20:00]\n대파 2단\n---\n[달빛포차] [2026-10-17 20:05]\n모레 아침에 양파 1망 주세요\n---\n";
        let res = await run(two);
        assert.deepStrictEqual(view(res), [["2026-10-18", "정상"], ["2026-10-19", "정상"]], "기본 납품일이 없으면: 수신일 +1일 / 모레 = 수신일 +2일");

        // 토요일 저녁 주문, 일요일 휴무라 기본 납품일이 월요일: '모레'도 월요일(수신일 +2일)이지 화요일이 아니다
        res = await run(two, "2026-10-19", { noDeliveryDays: [0] });
        assert.deepStrictEqual(view(res), [["2026-10-19", "정상"], ["2026-10-19", "정상"]], "모레 = 수신일 +2일 (기본 납품일 +1일 아님)");

        // 기본 납품일이 수신일 +2일보다 뒤(리드타임 3일): 날짜는 수신일 +2일 그대로 두고 그 줄만 확인필요
        res = await run(two, "2026-10-20");
        assert.deepStrictEqual(view(res), [["2026-10-20", "정상"], ["2026-10-19", "확인필요"]]);
        assert.strictEqual(res.resolved[1].사유, "'모레' 납품일 10/19(월): 기본 납품일 10/20(화)보다 이름 — 납품일 확인");
        assert.ok(res.resolved[1].item && res.resolved[1].수량 === 1, "품목·수량은 읽은 그대로 남는다");
        assert.deepStrictEqual([res.summary.pendingLines, res.summary.pendingOrders], [1, 1]);

        // '모레'가 배송 없는 요일(월요일 휴무)에 걸리면: 날짜 그대로 + 확인필요. 휴무 요일이 아니면 그냥 들어간다
        res = await run(two, "2026-10-18", { noDeliveryDays: [1] });
        assert.deepStrictEqual(view(res), [["2026-10-18", "정상"], ["2026-10-19", "확인필요"]]);
        assert.strictEqual(res.resolved[1].사유, "'모레' 납품일 10/19(월): 배송 없는 요일 — 납품일 확인");
        assert.deepStrictEqual(view(await run(two, "2026-10-18", { noDeliveryDays: [0, 2] })), [["2026-10-18", "정상"], ["2026-10-19", "정상"]]);
        assert.deepStrictEqual(view(await run(two, "2026-10-18")), [["2026-10-18", "정상"], ["2026-10-19", "정상"]], "휴무 요일을 안 넘기면 요일은 보지 않는다");
        // 두 가지가 다 걸리면 이유를 함께 적는다. '모레'가 아닌 주문은 기본 납품일이 휴무 요일이어도 묻지 않는다(담당자가 정한 날짜)
        res = await run(two, "2026-10-20", { noDeliveryDays: [1, 2] });
        assert.deepStrictEqual(view(res), [["2026-10-20", "정상"], ["2026-10-19", "확인필요"]]);
        assert.strictEqual(res.resolved[1].사유, "'모레' 납품일 10/19(월): 기본 납품일 10/20(화)보다 이름, 배송 없는 요일 — 납품일 확인");

        // 이미 다른 이유로 확인필요인 줄에는 이유를 덧붙인다(앞 이유는 그대로)
        res = await run("[달빛포차] [2026-10-17 20:05]\n양파 좀 모레 주세요\n---\n", "2026-10-20");
        assert.deepStrictEqual([res.resolved[0].status, res.resolved[0].사유], ["확인필요", "수량 불명확 · '모레' 납품일 10/19(월): 기본 납품일 10/20(화)보다 이름 — 납품일 확인"]);

        // 담당자가 확인 큐에서 정하면 정상으로 들어가고 날짜는 수신일 +2일 그대로. 담당자가 추가한 줄·직전 주문 복사도 같은 날짜
        res = await run(two, "2026-10-20");
        const okey = res.resolved[1].order.key, code = res.resolved[1].item.품목코드;
        res = await run(two, "2026-10-20", { resolutions: { [res.resolved[1].key]: { code, qty: 1 }, [`${okey}#add-1`]: { code: res.resolved[0].item.품목코드, qty: 3 } } });
        assert.deepStrictEqual(res.resolved.map((x) => [x.line.납품일, x.status, x.사유]), [["2026-10-20", "정상", res.resolved[0].사유], ["2026-10-19", "정상", "담당자 확인"], ["2026-10-19", "정상", "담당자 추가"]]);
        res = await run("[달빛포차] [2026-10-17 20:05]\n모레 어제 거 그대로 주세요\n---\n", "2026-10-19", { history: { 달빛포차: { [code]: 2 } } });
        assert.deepStrictEqual(view(res), [["2026-10-19", "정상"]], "직전 주문 복사도 수신일 +2일");

        // AI 가 읽은 결과도 같은 기준으로 본다(프롬프트의 규칙 = 수신일 +2일)
        const ai = { name: "AI(가짜)", extract: async (o) => ON.validateExtracted({ lines: [{ 품목명_원문: o.본문.includes("양파") ? "양파" : "대파", 규격: null, 수량: 1, 단위: null, 납품일: ON.deliveryDate(o), 메모: null, 확신도: 0.95 }] }, o) };
        res = await run(two, "2026-10-20", { extractor: ai, noDeliveryDays: [1] });
        assert.deepStrictEqual(view(res), [["2026-10-20", "정상"], ["2026-10-19", "확인필요"]]);
        assert.strictEqual(res.resolved[1].사유, "'모레' 납품일 10/19(월): 기본 납품일 10/20(화)보다 이름, 배송 없는 요일 — 납품일 확인");

        // 며칠 전 대화를 한참 뒤에 붙여넣어 수신일 +2일이 범위 검사(기본 납품일에서 두 달)에 걸리면 날짜가 비고, 그 줄도 묻는다
        res = await run(two, "2027-03-02");
        assert.deepStrictEqual(view(res), [["2027-03-02", "정상"], [null, "확인필요"]]);
        assert.strictEqual(res.resolved[1].사유, "'모레' 주문인데 납품일을 정하지 못함 — 납품일 확인");

        assert.strictEqual((await run("[가람식당] [2026-10-17 20:00]\n대파 2단\n양파 1망\n---\n[달빛포차] [2026-10-17 20:05]\n모레 아침에 양파 1망 주세요\n---\n", "2026-10-20")).mainDate, "2026-10-20", "대표 납품일은 줄 날짜에서 나온다");
      }
    } finally { Date.now = realNow; }
    // 규칙 엔진의 날짜 계산과 AI 프롬프트가 같은 규칙을 말한다
    const moreh = Kakao.toOrders(Kakao.parseMessages("[달빛포차] [2026-10-17 20:05]\n모레 아침에 양파 1망 주세요\n---\n").messages, { deliveryDate: "2026-10-20" })[0];
    assert.deepStrictEqual([ON.deliveryDate(moreh), ON.baseDeliveryDate(moreh)], ["2026-10-19", "2026-10-20"]);
    assert.deepStrictEqual([ON.deliveryDate({ ...moreh, 납품일기본: null }), ON.baseDeliveryDate({ ...moreh, 납품일기본: null })], ["2026-10-19", "2026-10-18"]);
    assert.strictEqual(ON.deliveryDate({ ...moreh, 본문: "양파 1망 주세요" }), "2026-10-20", "'모레'가 없으면 기본 납품일");
    assert.strictEqual(ON.deliveryDate({ ...moreh, 수신시각: { ...moreh.수신시각, y: 2026, mo: 12, d: 30 } }), "2027-01-01", "달·해를 넘겨도 수신일 +2일");
    assert.ok(/'모레'면 수신일\+2일\(.*수신일 기준\)/.test(ON.SYSTEM_PROMPT), "프롬프트: 모레 = 수신일 +2일");
    assert.ok(ON.llmPrompt(moreh, {}, new ON.Catalog(ws.items)).includes("\n기본 납품일: 2026-10-20\n"), "프롬프트의 기본 납품일은 '모레'로 바뀌지 않은 날짜");
  }

  // --- 9. 카톡 내보내기 샘플 = 기본 형식 샘플과 같은 20건
  {
    const roles = { "새벽들유통": "me" };
    const A = Kakao.toOrders(Kakao.parseMessages(read("input/orders.txt")).messages, { roles });
    const B = Kakao.toOrders(Kakao.parseMessages(read("input/orders_kakao.txt")).messages, { roles });
    const key = (o) => `${o.순번}|${o.거래처}|${o.수신시각.text}|${o.본문}`;
    assert.strictEqual(B.length, 20);
    assert.deepStrictEqual(B.map(key), A.map(key), "카톡 형식 샘플이 같은 주문을 만든다");
    const P = Kakao.parseMessages(read("input/orders_kakao.txt"));
    assert.deepStrictEqual(P.formats, ["pc"]); assert.strictEqual(P.rooms, 8, "샘플은 PC 내보내기, 방 8개");
    const D = Kakao.toOrders(Kakao.parseMessages(read("data/demo_day2.txt")).messages, { roles });
    assert.strictEqual(D.length, 6);
  }
  // --- 10. 내 배송표 서식: 머리글 찾기·열 짝짓기·검증
  {
    const rows = [["새벽들유통 일일 배송표", "새벽들유통 일일 배송표", "새벽들유통 일일 배송표"], ["납품일:", "", "", "", "", "", "", "작성:", "주문담당"], [], ["번호", "납품일자", "거래처", "품목", "규격", "수량", "단위", "비고", "기사", "확인"], [1, "2026-10-01", "예시식당", "대파", "1단", 2, "단"]];
    const t = Store.templateFromRows(rows, { name: "a.xlsx", sheet: "배송표" });
    assert.strictEqual(t.headerRow, 4, "병합 제목·'납품일:' 줄을 건너뛰고 머리글 줄을 찾는다");
    assert.deepStrictEqual(t.map, { 거래처명: 3, 품목명: 4, 납품일: 2, 규격: 5, 수량: 6, 단위: 7, 비고: 8, 순번: 1 });
    assert.deepStrictEqual(Store.guessTemplateMap(["일자", "거래처코드", "거래처명", "품목코드", "품목명", "규격", "수량", "단가", "적요"]), { 거래처코드: 2, 품목코드: 4, 거래처명: 3, 품목명: 5, 납품일: 1, 규격: 6, 수량: 7, 비고: 9 });
    assert.strictEqual(Store.templateFromRows([[1, 2, 3], ["a"]]), null, "머리글이 없으면 null");
    assert.strictEqual(Store.templateFromRows([["배송표"], ["납품일:", "2026-11-02", "작성:", "김담당"], ["거래처", "품목", "수량"]]).headerRow, 3, "머리말 줄보다 열 이름이 맞는 줄이 머리글");
    assert.strictEqual(Store.templateFromRows([["a", "b", "c"], ["d", "e", "f"]]), null, "열 이름이 하나도 안 맞으면 머리글로 보지 않는다");
    const bad = Store.normalizeTemplate({ name: "<b>x</b>", sheet: "s", headerRow: 999, headers: ["거래처", "<script>", "수량"], map: { 거래처명: 1, 수량: 7, __proto__: { x: 1 }, 없는필드: 2 }, file: "not base64!!" });
    assert.strictEqual(bad.headerRow, 100); assert.deepStrictEqual(bad.map, { 거래처명: 1 }); assert.strictEqual(bad.file, "", "잘못된 파일 문자열은 버린다");
    assert.strictEqual(Store.normalizeTemplate({ headers: [] }), null);
    assert.strictEqual(Store.normalizeTemplate({ headers: ["a", "b", "c"], file: "A".repeat(Store.TEMPLATE_FILE_MAX * 2) }).file, "", "너무 큰 서식 파일은 머리글만 남긴다");
    const ws3 = Store.importJson(JSON.stringify({ items: [{ 품목코드: "X1", 품목명: "대파", 규격: "1단", 단위: "단" }], settings: { template: { name: "t.xlsx", sheet: "s", headerRow: 2, headers: ["거래처", "품목", "수량"], map: { 거래처명: 1, 품목명: 2, 수량: 3 }, file: "QUJD" } } }));
    assert.strictEqual(ws3.settings.template.file, "QUJD", "백업을 거쳐도 서식이 남는다");
  }
  // --- 11. 안 온 단골: 최근 7일 안에 주문했고 2번 이상인 거래처 중 이번 배치에 없는 곳
  {
    const w = Store.blank();
    Object.assign(Store.ensureClient(w, "단골"), { 주문횟수: 5, 직전주문일: "2026-10-30" });
    Object.assign(Store.ensureClient(w, "오늘온집"), { 주문횟수: 5, 직전주문일: "2026-10-31" });
    Object.assign(Store.ensureClient(w, "옛날집"), { 주문횟수: 9, 직전주문일: "2026-10-20" });
    Object.assign(Store.ensureClient(w, "한번온집"), { 주문횟수: 1, 직전주문일: "2026-10-31" });
    Object.assign(Store.ensureClient(w, "미래"), { 주문횟수: 3, 직전주문일: "2026-11-05" });
    const miss = Store.missingClients(w, [{ 거래처: "오늘온집" }], "2026-11-01");
    assert.deepStrictEqual(miss.map((m) => m.name), ["단골"]);
    // 요일 기록이 쌓인 거래처는 '이 요일에 보통 주문하는 곳'만: 월요일(1)마다 주문하던 곳은 월요일에만, 주 1회 거래처를 매일 띄우지 않는다
    Object.assign(Store.ensureClient(w, "월요집"), { 주문횟수: 10, 직전주문일: "2026-10-26", 주문요일: { 1: 9 } });
    Object.assign(Store.ensureClient(w, "주말집"), { 주문횟수: 10, 직전주문일: "2026-10-31", 주문요일: { 6: 5, 0: 4 } });
    assert.deepStrictEqual(Store.missingClients(w, [], "2026-11-02").map((m) => m.name), ["월요집", "오늘온집", "단골"], "월요일: 월요집은 요일 기준으로, 나머지는 7일 기준");
    assert.ok(!Store.missingClients(w, [], "2026-11-03").some((m) => m.name === "월요집" || m.name === "주말집"), "화요일: 월요집·주말집은 띄우지 않는다");
    assert.ok(Store.missingClients(w, [], "2026-11-07").some((m) => m.name === "주말집" && m.byWeekday), "토요일: 주말집");
    // 확정하면 요일이 쌓이고, 같은 날 다시 확정해도 두 번 세지 않는다
    const roles = { "새벽들유통": "me" };
    const w2 = Store.loadSample(Store.blank(), sample);
    const cat2 = new ON.Catalog(w2.items, w2.clientAliases);
    const r2 = await ON.runOrders({ orders: Kakao.toOrders(Kakao.parseMessages(read("input/orders_kakao.txt")).messages, { roles }), catalog: cat2, history: Store.history(w2), extractor: new ON.RuleExtractor(cat2, Store.history(w2)) });
    Store.confirmDay(w2, r2); Store.confirmDay(w2, r2);
    assert.deepStrictEqual(w2.clients["가람식당"].주문요일, { [new Date("2026-10-17T00:00:00").getDay()]: 1 });
    assert.deepStrictEqual(Store.importJson(Store.exportJson(w2)).clients["가람식당"].주문요일, w2.clients["가람식당"].주문요일, "백업을 거쳐도 요일 기록이 남는다");
    assert.deepStrictEqual(Store.missingClients(w, [], "2026-11-07").map((m) => m.name), ["주말집", "미래", "오늘온집"], "토요일: 요일 단골이 먼저, 월말을 넘겨도 날짜 차이가 맞다(8일 지난 단골은 빠짐)");
  }
  console.log("store/kakao tests OK");
})().catch((e) => { console.error(e); process.exit(1); });
