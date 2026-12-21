/* 이카운트 "판매입력" 서식의 줄을 만드는 규칙.
 *
 * 화면(이카운트 업로드 엑셀 · 붙여넣기용 복사 · "이카운트로 보내기" 미리보기)과 서버 함수(이카운트로 보내기)가 이 파일을 같이 쓴다.
 * 서버 쪽 복사본은 scripts/sync-shared.mjs 가 supabase/functions/_shared/ 에 만든다 — 이 파일을 고치면 그 스크립트를 돌린다.
 *
 * 줄의 규칙(엑셀과 API 가 같다)
 *   - 정상 줄만 넣는다(확인할 줄·제외한 줄은 넣지 않는다).
 *   - 같은 거래처 = 같은 순번(한 전표). 거래유형은 11(과세매출). 단가·금액은 비운다.
 *   - 거래처코드 = 거래처의 이카운트 거래처코드. 품목코드 = 품목의 이카운트 코드(없으면 품목코드). 출하창고 = 설정의 출하창고 코드.
 *   - 일자 = 그 줄의 납품일(없으면 그날의 납품일). 적요 = 주문 표현 원문( / 거래처코드 없음 / 직접 고름).
 *
 * 엑셀·복사(rows)는 지금까지와 글자 하나까지 같아야 한다 — tests/fixtures/ecount-golden.json 으로 고정해 두었다.
 * API 로 보낼 때(slips → slipRows)만 다른 점: 이카운트 코드가 없는 거래처·품목의 줄은 보내지 않고 빠진 것으로 알려 준다(추측으로 채우지 않는다).
 *
 * ON 은 core.js(OrderNote). 이 파일은 core.js 없이도 불러올 수 있어야 해서 인자로 받는다.
 * 브라우저에서는 window.OrderNoteEcount, Node(테스트)·서버 함수에서는 require()/import 로 쓴다. */
(function (root) {
  "use strict";

  // 이카운트 "판매입력 → 웹자료올리기" 서식의 공통 골격
  const HEAD = ["일자", "순번", "거래처코드", "거래처명", "담당자", "출하창고", "거래유형", "통화", "환율", "품목코드", "품목명", "규격", "수량", "단가(vat포함)", "단가", "외화금액", "공급가액", "부가세", "적요"];
  const IO_TYPE = "11";          // 거래유형: 과세매출
  const MAX_NOTE = 200;          // 서버가 받는 적요의 길이(엑셀에는 자르지 않고 넣는다 — 지금까지와 같게)
  const hasOwn = (o, k) => !!o && Object.prototype.hasOwnProperty.call(o, k);
  const date8 = (iso) => String(iso).replace(/-/g, "");

  /** 서식의 한 줄(19칸). 엑셀·복사·API 가 모두 이 함수로 줄을 만든다. */
  function row(f) {
    return [f.일자, f.순번, f.거래처코드, f.거래처명, "", f.출하창고, IO_TYPE, "", "", f.품목코드, f.품목명, f.규격, f.수량, "", "", "", "", "", f.적요];
  }

  /** 품목의 이카운트 품목코드. 엑셀 규칙: 이카운트 코드 칸이 비어 있으면 품목코드를 쓴다. */
  const itemCodeForExcel = (item) => item.ERP코드 || item.품목코드;
  /** API 로 보낼 때의 품목코드. mode = "erp"(기본): 이카운트 코드 칸에 적은 품목만 — 없으면 "".  mode = "item": 엑셀과 같이 품목코드를 대신 쓴다. */
  const itemCodeForApi = (item, mode) => (mode === "item" ? itemCodeForExcel(item) : (item.ERP코드 || ""));
  const clientOf = (ws, name) => (hasOwn(ws.clients, name) ? ws.clients[name] : null);
  const noteOf = (ON, r, noClientCode) => [ON.rawText(r), noClientCode ? "거래처코드 없음" : "", r.resolved ? "직접 고름" : ""].filter(Boolean).join(" / ");
  const okLines = (res) => res.resolved.filter((r) => r.status === "정상");

  /** 엑셀·붙여넣기용 복사의 줄. (4단계 전의 web/app.js ecountRows 와 같은 결과) */
  function rows(ON, ws, res) {
    const out = [];
    let seq = 0;
    const anyCode = Object.values(ws.clients).some((c) => c.ERP코드);
    for (const [client, rs] of ON.groupBy(okLines(res), (r) => r.order.거래처)) {
      seq++;
      const c = clientOf(ws, client);
      for (const r of rs) {
        out.push(row({
          일자: date8(r.line.납품일 || res.mainDate), 순번: seq, 거래처코드: c?.ERP코드 || "", 거래처명: client, 출하창고: ws.settings.warehouse || "",
          품목코드: itemCodeForExcel(r.item), 품목명: r.item.품목명, 규격: r.item.규격, 수량: ON.fmtNum(r.수량), 적요: noteOf(ON, r, anyCode && !c?.ERP코드),
        }));
      }
    }
    return out;
  }

  /**
   * "이카운트로 보내기"에 쓸 묶음을 만든다(화면). 정상 줄을 엑셀과 같은 순서로 돌면서, 같은 거래처·같은 납품일을 한 전표로 묶는다.
   *   opts.itemCodeMode : "erp"(기본) | "item"  — 위 itemCodeForApi
   *   opts.skip(r)      : true 를 돌려주는 줄은 넣지 않는다 — 화면이 "확정한 뒤에 들어온 줄"을 빼는 데 쓴다(확정한 것만 보낸다)
   * 돌려주는 값
   *   slips    : [{ date: "YYYY-MM-DD", client, lines: [{ code: 품목코드, qty: 수량, note: 적요 }] }]   ← 서버로 보내는 모양(이카운트 코드는 서버가 사전에서 찾는다)
   *   excluded : [{ client, date, why: "unconfirmed" | "client_code" | "item_code", code, name, qty, raw }]   ← 보내지 않는 줄과 그 이유
   *   noWarehouse : 출하창고 코드가 비어 있는가(비어 있으면 보내지 않는다)
   */
  function slips(ON, ws, res, opts) {
    const mode = opts && opts.itemCodeMode === "item" ? "item" : "erp";
    const skip = opts && typeof opts.skip === "function" ? opts.skip : null;
    const bySlip = new Map();
    const excluded = [];
    for (const [client, rs] of ON.groupBy(okLines(res), (r) => r.order.거래처)) {
      const c = clientOf(ws, client);
      for (const r of rs) {
        const date = r.line.납품일 || res.mainDate;
        const info = { client, date, code: r.item.품목코드, name: r.item.품목명, qty: r.수량, raw: ON.rawText(r) };
        if (skip && skip(r)) { excluded.push({ ...info, why: "unconfirmed" }); continue; }
        if (!c || !c.ERP코드) { excluded.push({ ...info, why: "client_code" }); continue; }
        if (!itemCodeForApi(r.item, mode)) { excluded.push({ ...info, why: "item_code" }); continue; }
        const key = `${date}|${client}`;
        if (!bySlip.has(key)) bySlip.set(key, { date, client, lines: [] });
        bySlip.get(key).lines.push({ code: r.item.품목코드, qty: r.수량, note: noteOf(ON, r, false).slice(0, MAX_NOTE) });
      }
    }
    return { slips: [...bySlip.values()], excluded, noWarehouse: !String(ws.settings.warehouse || "").trim() };
  }

  /**
   * 한 전표의 줄을 서식의 줄로 만든다(서버). 이카운트 코드는 브라우저가 보낸 값을 쓰지 않고 그 유통사의 사전(ws)에서 찾는다.
   *   slip  : { date, client, lines: [{ code, qty, note }] }      seq: 이 전표의 순번
   *   opts  : { itemCodeMode }
   * 돌려주는 값: { rows: [[19칸] …], lines: [{ code, prod_cd, name, spec, qty, note }] }  또는  { error: "unknown_client" | "client_code" | "unknown_item" | "item_code" | "warehouse", code? }
   */
  function slipRows(ON, ws, slip, seq, opts) {
    const mode = opts && opts.itemCodeMode === "item" ? "item" : "erp";
    const warehouse = String(ws.settings.warehouse || "").trim();
    if (!warehouse) return { error: "warehouse" };
    const c = clientOf(ws, slip.client);
    if (!c) return { error: "unknown_client" };
    if (!c.ERP코드) return { error: "client_code" };
    const byCode = new Map(ws.items.map((i) => [i.품목코드, i]));
    const out = [], lines = [];
    for (const l of slip.lines) {
      const item = byCode.get(l.code);
      if (!item) return { error: "unknown_item", code: l.code };
      const prod = itemCodeForApi(item, mode);
      if (!prod) return { error: "item_code", code: l.code };
      const qty = ON.fmtNum(l.qty);
      out.push(row({ 일자: date8(slip.date), 순번: seq, 거래처코드: c.ERP코드, 거래처명: slip.client, 출하창고: warehouse, 품목코드: prod, 품목명: item.품목명, 규격: item.규격, 수량: qty, 적요: l.note }));
      lines.push({ code: item.품목코드, prod_cd: prod, name: item.품목명, spec: item.규격, qty, note: l.note });
    }
    return { rows: out, lines };
  }

  const api = { HEAD, IO_TYPE, MAX_NOTE, row, rows, slips, slipRows, itemCodeForExcel, itemCodeForApi };
  root.OrderNoteEcount = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
