/* 거래처 확인서를 "저장된 오늘 작업"에서 다시 만드는 규칙 (5단계: 확인서를 알림톡으로 보내기).
 *
 * 확인서 글 자체는 core.js 의 confirmations(resolved) 가 만든다 — 이 파일은 그 글을 바꾸지 않는다.
 * 이 파일이 하는 일은 그 앞뒤다:
 *   - 오늘 작업(붙여넣은 글·발신자 역할·AI 가 읽어 둔 결과·담당자가 고른 줄)을 화면과 같은 순서로 다시 읽어 resolved 를 만든다.
 *     서버 함수(notify)는 브라우저가 보낸 글을 쓰지 않고, DB 에 저장된 오늘 작업을 이 파일로 다시 읽어 확인서를 직접 만든다.
 *     AI 는 부르지 않는다: 화면이 AI 로 읽어 저장해 둔 결과(session.extracted)만 쓰고, 없는 주문은 화면처럼 기본(규칙) 방식으로 읽는다.
 *   - 확정한 줄만 고른다(확정한 뒤에 들어온 줄 = 화면의 "추가분"은 다시 확정할 때까지 보내지 않는다).
 *   - 이미 보낸 확인서와 견주어 처음 보냄 / 추가분만 보냄 / 이미 보냄 / 보낸 뒤 바뀜을 가린다.
 * 화면(app.js)도 발신자 역할을 이 파일로 정한다 — 화면과 서버가 같은 주문을 보게 하려고 한 곳에 두었다.
 * 브라우저에서는 window.OrderNoteConfirm, Node(테스트)에서는 require() 로 쓴다. 서버 함수용으로도 복사된다(scripts/sync-shared.mjs). */
(function (root) {
  "use strict";

  // 서버 모드의 AI 읽기 방식 이름. AI 결과 캐시의 키에 들어간다 — app.js 의 SERVER_AI_NAME 과 같아야 한다.
  const SERVER_AI_NAME = "AI";
  // "추가분" 확인서의 둘째 줄. 먼저 보낸 확인서를 대신하는 것으로 읽히지 않게 한다(복사해서 보내는 확인서에는 들어가지 않는다).
  const ADDED_NOTE = "※ 추가 주문분입니다. 앞서 보내 드린 확인 내용에 더해집니다.";
  const LIVE = new Set(["sending", "accepted", "unknown"]);        // 나갔거나 나갔을 수 있는 것
  const hasOwn = (o, k) => !!o && Object.prototype.hasOwnProperty.call(o, k);

  /** 발신자 역할. 저장된 선택 > 설정의 담당자 이름 > 추론(1:1 방 상대가 아닌 유일한 사람, 또는 여러 방에 다 나오는 사람). 방 상대는 절대 담당자로 보지 않는다.
   *  돌려주는 값: { roles: { 발신자: "order" | "me" | "skip" }, inferred: 추론으로 담당자로 본 이름들 } */
  function roles(ON, ws, stats, parsed) {
    const norm = ON.normName;
    const me = new Set(ws.settings.담당자이름.map(norm));
    const saved = ws.session.senders || {};
    const partners = new Set((parsed.partners || []).map(norm));
    const nonPartner = stats.filter((s) => partners.size && !partners.has(norm(s.name)));
    const out = {};
    const inferred = [];
    for (const s of stats) {
      let role = "order";
      if (hasOwn(saved, s.name)) role = saved[s.name];
      else if (me.has(norm(s.name))) role = "me";
      else if (!partners.has(norm(s.name)) && ((nonPartner.length === 1 && nonPartner[0] === s) || ((parsed.rooms || 0) >= 2 && s.rooms >= 2))) { role = "me"; inferred.push(s.name); }
      out[s.name] = role;
    }
    return { roles: out, inferred };
  }

  /** 저장된 오늘 작업의 글을 화면(app.js 의 parseInput)과 같은 순서로 주문으로 묶는다. 화면이 항상 채워 두는 두 날짜가 없으면 null(추측하지 않는다). */
  function sessionOrders(ON, Kakao, Store, ws) {
    const s = ws.session;
    if (!s.deliveryDate || !s.baseDate) return null;
    const parsed = Kakao.parseMessages(s.ordersText || "", { baseDate: s.baseDate });
    const r = roles(ON, ws, Kakao.senderStats(parsed.messages), parsed);
    return Kakao.toOrders(parsed.messages, { roles: r.roles, mergeGapMin: ws.settings.mergeGapMin, clientNameFor: (n) => Store.clientNameFor(ws, n), deliveryDate: s.deliveryDate });
  }

  /**
   * 저장된 오늘 작업을 화면(app.js 의 process)과 같은 방법으로 다시 읽는다. AI 를 부르지 않는다.
   * 읽는 방법이 "AI 해석"(서버 모드)이면 화면이 읽어 저장해 둔 결과만 쓰고, 없는 주문은 기본(규칙) 방식으로 읽는다 — 화면이 그 주문을 보여 주는 방식과 같다.
   * 돌려주는 값: core.js 의 runOrders 결과({ orders, resolved, mainDate, … }) 또는 null(오늘 작업에 날짜가 없다).
   */
  async function resolveSession(ON, Kakao, Store, ws) {
    const orders = sessionOrders(ON, Kakao, Store, ws);
    if (!orders) return null;
    const catalog = new ON.Catalog(ws.items, ws.clientAliases);
    const history = Store.history(ws);
    const rule = new ON.RuleExtractor(catalog, history);
    const ai = ws.settings.engine === "llm";
    const extractor = !ai ? rule : {
      name: SERVER_AI_NAME, cacheKey: SERVER_AI_NAME,
      // 캐시에 없는 주문: 화면의 FallbackExtractor 처럼 규칙 엔진 결과로 대신하고 캐시에 넣지 않는다(fallback)
      extract: async (order) => { const ext = await rule.extract(order); ext.fallback = true; return ext; },
    };
    return ON.runOrders({ orders, catalog, history, extractor, cache: ai ? { ...ws.session.extracted } : null, resolutions: ws.session.resolutions, noDeliveryDays: ws.settings.noDeliveryDays });
  }

  /** 확인서에 글로 나오는 줄인가 — core.js 의 confirmations 가 넣는 줄과 같다(정상 줄, 그리고 자리표시가 아닌 확인 중 줄). */
  const shows = (r) => r.status === "정상" || (r.status === "확인필요" && !String(r.line.품목명_원문).startsWith("("));
  /** 그 줄이 확인서 글에 주는 것 전부(품목·수량·고객이 쓴 수량과 단위·납품일, 확인 중이면 원문). 이 값이 같으면 글의 그 부분도 같다. */
  function rowSig(ON, r) {
    return JSON.stringify([r.status === "정상" ? 1 : 0, r.item ? r.item.품목코드 : "", r.수량 ?? null, r.line.수량 ?? null, r.line.단위 || "", r.line.납품일 || "", r.status === "정상" ? "" : ON.rawText(r)]);
  }

  /**
   * 거래처별로 확정한 줄을 모은다.
   * 돌려주는 값: Map(거래처 → { rows: 확정한 줄(전부), basis: { 줄 키: 내용 }(확인서에 글로 나오는 줄만), unconfirmed: 확정한 뒤에 들어온 줄 수 })
   */
  function clientRows(ON, ws, resolved) {
    const confirmed = new Set(ws.session.confirmedKeys || []);
    const out = new Map();
    for (const r of resolved) {
      const client = r.order.거래처;
      if (!out.has(client)) out.set(client, { rows: [], basis: {}, unconfirmed: 0 });
      const g = out.get(client);
      if (!confirmed.has(r.key)) { g.unconfirmed++; continue; }
      g.rows.push(r);
      if (shows(r)) g.basis[r.key] = rowSig(ON, r);
    }
    return out;
  }

  /**
   * 한 거래처의 확인서 글(복사해서 보내는 것과 같은 글). 유통사 이름·꼬리말을 정한 **바로 다음에** 만든다 —
   * core.js 는 이 둘을 모듈 안에 하나만 들고 있어서, 서버 함수가 여러 유통사의 요청을 번갈아 처리할 때 사이에 다른 일이 끼면 이름이 섞일 수 있다.
   * 그래서 이 함수는 기다리는 곳(await) 없이 한 번에 끝나고, 만든 글의 머리줄이 이 유통사의 이름인지 한 번 더 확인한다.
   * 유통사 이름이 비어 있으면 만들지 않는다(core.js 는 빈 이름을 받으면 앞서 쓰던 이름을 그대로 쓴다). 돌려주는 값: { client, text, pending } 또는 null.
   */
  function confirmationFor(ON, ws, rows, client) {
    const name = ON.cleanText(ws.settings.유통사명, 40).trim();
    if (!name || !rows.length) return null;
    ON.setDistributor(name, ws.settings.confirmFooter == null ? "" : ws.settings.confirmFooter);
    const list = ON.confirmations(rows);
    if (list.length !== 1 || list[0].client !== client || !list[0].text.startsWith(`[${name}] 주문 확인\n`)) return null;
    return list[0];
  }

  /** "추가분" 확인서: 머리줄 다음에 추가분 안내 한 줄을 넣는다. */
  function addedText(text) {
    const i = text.indexOf("\n");
    return i < 0 ? `${text}\n${ADDED_NOTE}` : `${text.slice(0, i)}\n${ADDED_NOTE}${text.slice(i)}`;
  }

  /** 확인서의 납품일 표기("10/21·10/22"). core.js 의 confirmations 가 쓰는 것과 같은 식이다(정상 줄의 납품일, 없으면 "다음"). */
  function whenText(rows) {
    const dates = new Set();
    for (const r of rows) if (r.status === "정상" && r.line.납품일) dates.add(r.line.납품일);
    return [...dates].sort().map((d) => `${+d.slice(5, 7)}/${+d.slice(8, 10)}`).join("·") || "다음";
  }
  /** 확인서에 들어간 품목 수(정상 줄의 서로 다른 품목). */
  const itemCount = (rows) => new Set(rows.filter((r) => r.status === "정상").map((r) => r.item.품목코드)).size;

  /**
   * 이미 보낸 확인서와 견주어 이 거래처에 무엇을 할지 정한다.
   *   basis   지금의 확정한 줄 { 줄 키: 내용 }
   *   priors  그 거래처·그 납품일의 발송 기록 [{ id, batch_id, status, kind, basis, part_no, part_count, at, by }] (오래된 것부터)
   *   forced  사람이 "다시 보내기"를 골랐다
   * 돌려주는 값: { status, keys, missing, prior }
   *   status  new      처음 보낸다(전체)
   *           added    보낸 뒤 늘어난 줄만 "추가분"으로 보낸다 — keys 가 그 줄들
   *           forced   사람이 고른 "다시 보내기"(전체)
   *           sent     이미 보냈다(보내는 중·보냈는지 모르는 것 포함) → 보내지 않는다
   *           changed  보낸 줄이 지금은 없거나 내용이 다르다 → 보내지 않고 사람에게 묻는다 — missing 이 그런 줄 수
   *           partial  나눠 보낸 것 중 일부만 나갔다 → 보내지 않고 사람에게 묻는다
   *   prior   앞서 보낸 것의 요약(없으면 null)
   */
  function planClient({ basis, priors, forced }) {
    const groups = new Map();
    for (const p of Array.isArray(priors) ? priors : []) {
      if (!groups.has(p.batch_id)) groups.set(p.batch_id, []);
      groups.get(p.batch_id).push(p);
    }
    let sent = null, partial = false, last = null;
    const live = [];
    for (const g of groups.values()) {
      const alive = g.filter((p) => LIVE.has(p.status));
      if (!alive.length) continue;                                  // 전부 거절됐거나 사람이 "가지 않았다"고 확인한 발송: 없던 일
      live.push(...alive);
      last = g;
      partial = alive.length !== g.length || g.length !== (g[0].part_count || 1);   // 가장 나중 발송이 일부만 나갔는가
      if (partial) continue;
      const b = g[0].basis && typeof g[0].basis === "object" ? g[0].basis : {};
      // 전체를 보낸 것(처음·다시 보내기)은 그때의 내용 전체다 → 앞의 기록을 대신한다. 추가분은 더한다
      sent = g[0].kind === "added" && sent ? { ...sent, ...b } : { ...b };
    }
    const prior = live.length ? {
      count: live.length, at: last[last.length - 1].at || null, by: last[last.length - 1].by || "",
      unknown: live.filter((p) => p.status === "unknown").length, sending: live.filter((p) => p.status === "sending").length,
      unknown_ids: live.filter((p) => p.status === "unknown").map((p) => p.id),
    } : null;
    const all = Object.keys(basis);
    if (forced) return { status: "forced", keys: all, missing: 0, prior };
    if (partial) return { status: "partial", keys: [], missing: 0, prior };
    if (!sent) return { status: "new", keys: all, missing: 0, prior };
    const missing = Object.keys(sent).filter((k) => basis[k] !== sent[k]).length;
    if (missing) return { status: "changed", keys: [], missing, prior };
    const added = all.filter((k) => !hasOwn(sent, k));
    return added.length ? { status: "added", keys: added, missing: 0, prior } : { status: "sent", keys: [], missing: 0, prior };
  }

  const api = { SERVER_AI_NAME, ADDED_NOTE, roles, sessionOrders, resolveSession, clientRows, confirmationFor, addedText, whenText, itemCount, planClient, rowSig, shows };
  root.OrderNoteConfirm = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
