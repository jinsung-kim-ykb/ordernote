// 비교 스크립트(scripts/eval-ai.mjs) 테스트: node --test tests/eval-ai.test.mjs
// 실제 Claude API 는 부르지 않는다.
//  - --fake: 가짜 모델로 끝까지 돌고 표가 나온다
//  - 진짜 호출 경로(SDK → HTTP)도 확인한다: 이 테스트가 띄운 가짜 Claude 서버(127.0.0.1)로 보내게 해서, 요청의 모양과 표를 본다
//  - 키가 없으면 돌지 않고 방법을 알려 준다. 키는 출력에 나오지 않는다
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import path from "node:path";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
const ON = require("../web/core.js");
const Store = require("../web/store.js");
const fs = require("node:fs");
const read = (p) => fs.readFileSync(path.join(root, p), "utf8");
const FAKE_KEY = "test-key-not-real";

function run(args, env = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["scripts/eval-ai.mjs", ...args], { cwd: root, env: { PATH: process.env.PATH, HOME: process.env.HOME, NO_PROXY: "127.0.0.1,localhost", ...env } });
    let out = "", err = "";
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { err += d; });
    child.on("close", (code) => resolve({ code, out, err }));
  });
}
const tableRows = (out) => out.split("\n").filter((l) => /^\| \d+ \|/.test(l)).map((l) => l.split("|").slice(1, -1).map((c) => c.trim()));

test("가짜 모델(--fake): 끝까지 돌고 표가 나온다 — 사전 50개와 시험용 2,000개, 네 방식", async () => {
  const r = await run(["--fake"]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /가짜 모델로 돌린 결과 — 스크립트가 끝까지 도는지만 확인한 것이고, 숫자\(정확도·토큰·시간\)는 의미가 없습니다/);
  const rows = tableRows(r.out);
  assert.deepEqual(rows.map((x) => [x[0], x[1]]), [50, 2000].flatMap((n) => ["기본(규칙) — 참고", "지금: 한 번 호출", "한 번 호출 + 캐싱 배치", "도구 방식"].map((m) => [String(n), m])));
  for (const x of rows) assert.deepEqual(x.slice(2, 5), ["0", "0", "0"], "가짜 모델은 규칙 엔진의 답을 그대로 낸다 → 정답셋과 같다");
  assert.ok(rows.filter((x) => x[1] === "도구 방식").every((x) => Number(x[11]) === 2 && Number(x[12]) > 0), "도구 방식: 왕복 2번, 도구 호출 있음");
  assert.match(r.out, /ORDERNOTE_TOOLS_MIN_ITEMS/);
});

test("키가 없으면 돌지 않고 방법을 알려 준다", async () => {
  const r = await run([]);
  assert.equal(r.code, 2);
  assert.match(r.err, /ANTHROPIC_API_KEY 환경변수가 없습니다/);
  assert.equal(r.out, "");
});

test("진짜 호출 경로: SDK 가 보낸 요청의 모양(캐시 표시·도구·스키마)과 결과 표 — 가짜 Claude 서버로", async () => {
  // 가짜 Claude 서버: 받은 요청을 적어 두고, 규칙 엔진이 읽은 것을 답한다. 도구 요청에는 품목 찾기 → 제출 순서로 답한다.
  const ws = Store.loadSample(Store.blank(), { items: read("data/items.csv"), history: read("data/history.json"), orders: "" });
  const catalog = new ON.Catalog(ws.items, ws.clientAliases), rule = new ON.RuleExtractor(catalog, Store.history(ws));
  const seen = [];
  let seq = 0;
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
    seen.push({ url: req.url, key: req.headers["x-api-key"] || req.headers.authorization || "", body });
    const first = body.messages[0].content;
    const order = ON.parseOrders(`[${/거래처: (.*)\n/.exec(first)[1]}] [${/수신시각: (.*)\n/.exec(first)[1]}]\n${/\[메시지\]\n([\s\S]*)$/.exec(first)[1]}\n---\n`)[0];
    const lines = (await rule.extract(order)).lines;
    const usage = { input_tokens: 900, output_tokens: 60, cache_read_input_tokens: body.tools ? 500 : 3000, cache_creation_input_tokens: 0 };
    const content = !body.tools ? [{ type: "text", text: JSON.stringify({ lines }) }]
      : body.messages.length > 1 ? [{ type: "tool_use", id: `toolu_${++seq}`, name: "submit_order", input: { lines } }]
        : [{ type: "tool_use", id: `toolu_${++seq}`, name: "find_items", input: { 표현: (lines[0] ? lines[0].품목명_원문 : "대파").slice(0, 40) } }];
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ id: "msg_test", type: "message", role: "assistant", model: body.model, content, stop_reason: body.tools ? "tool_use" : "end_turn", stop_sequence: null, usage }));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    const r = await run(["--sizes", "50", "--model", "claude-haiku-5-5"], { ANTHROPIC_API_KEY: FAKE_KEY, ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.address().port}` });
    assert.equal(r.code, 0, r.err);
    assert.ok(!r.out.includes(FAKE_KEY) && !r.err.includes(FAKE_KEY), "키는 출력에 나오지 않는다");
    assert.match(r.out, /비교 결과 — 모델 `claude-haiku-5-5`, 주문 20건\(샘플 정답셋\)/);
    const rows = tableRows(r.out);
    assert.deepEqual(rows.map((x) => x[1]), ["기본(규칙) — 참고", "지금: 한 번 호출", "한 번 호출 + 캐싱 배치", "도구 방식"]);
    for (const x of rows) assert.deepEqual(x.slice(2, 5), ["0", "0", "0"]);
    assert.deepEqual(rows.map((x) => x[14]), ["–", "기준", "통과", "통과"]);
    assert.deepEqual([rows[2][6], rows[2][7], rows[2][9]], ["3,900", "3,000", "60"], "입력 토큰은 캐시 읽기를 합쳐서 보여 준다");
    assert.deepEqual([rows[3][11], rows[3][12]], ["2.0", "1.0"]);
    // 요청: 20건 × (지금 1 + 캐싱 1 + 도구 2번 왕복) = 80번, 전부 /v1/messages 로, 환경변수의 키로
    assert.equal(seen.length, 80);
    assert.ok(seen.every((q) => q.url === "/v1/messages" && String(q.key).includes(FAKE_KEY) && q.body.model === "claude-haiku-5-5"));
    const [now, single] = [seen[0].body, seen[20].body];
    assert.equal(now.system, ON.SYSTEM_PROMPT, "지금: 1·2단계의 요청 그대로(시스템은 글 하나, 품목 마스터는 사용자 글 안에)");
    assert.ok(now.messages[0].content.includes("[품목 마스터(참고용)]") && now.output_config.format.type === "json_schema");
    assert.deepEqual(single.system.map((b) => !!b.cache_control), [false, true], "캐싱 배치: 품목 마스터 블록에 캐시 표시");
    assert.ok(single.system[1].text.startsWith("[품목 마스터(참고용)]") && !single.messages[0].content.includes("[품목 마스터"));
    const tools = seen.slice(40).map((q) => q.body);
    assert.ok(tools.every((b) => b.tools.map((t) => t.name).join() === "find_items,client_history,submit_order" && b.system[0].cache_control.type === "ephemeral"));
    assert.ok(tools.every((b) => !JSON.stringify(b.system).includes("- 대파 |")), "도구 방식은 품목 마스터를 보내지 않는다");
    const second = tools.find((b) => b.messages.length === 3);
    assert.deepEqual([second.messages[1].role, second.messages[1].content[0].type, second.messages[2].content[0].type], ["assistant", "tool_use", "tool_result"]);
    assert.equal(second.messages[2].content[0].tool_use_id, second.messages[1].content[0].id);
  } finally { await new Promise((r) => server.close(r)); }
});
