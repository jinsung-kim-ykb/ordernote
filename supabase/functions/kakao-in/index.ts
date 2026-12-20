// Edge Function: kakao-in — 유통사의 카카오톡 채널(챗봇 스킬)로 들어온 글을 받아 저장하고, 고정 문구로 바로 답한다.
//
//   POST /functions/v1/kakao-in/<유통사별 수신 토큰>
//   요청: 카카오 챗봇 스킬 요청(userRequest.utterance = 보낸 글, userRequest.user.id = 발신자 키)
//   응답: { "version": "2.0", "template": { "outputs": [ { "simpleText": { "text": "주문 접수했습니다. 확인 후 안내드리겠습니다." } } ] } }
//
// 카카오 서버는 Supabase 로그인 토큰을 보내지 않는다. 그래서 플랫폼의 JWT 검사를 끄고(supabase/config.toml 의 verify_jwt = false,
// withSupabase auth: 'none'), 주소에 든 수신 토큰으로만 인증한다. 토큰은 오더노트 설정 화면에서 대표가 만든다(DB 에는 해시만 있다).
// 알맹이는 ../_shared/kakao-in-core.mjs — 답장을 돌려주기 전에는 AI 도 외부 호출도 없이 DB 함수 kakao_receive 한 번만 부른다(5초 안에 답해야 한다).
//
// 로그에는 사유 이름만 남긴다. 수신 토큰(주소)과 받은 글은 남기지 않는다.
//
// 3단계: 저장에 성공하면 답장을 돌려준 뒤에 서버 자동 처리(../_shared/auto-core.mjs)를 백그라운드로 건다.
//   - 답장(Response)을 먼저 만들고, 자동 처리는 그 응답을 기다리게 하지 않는다(EdgeRuntime.waitUntil).
//   - 자동 처리 코드는 그때 가서 불러온다(동적 import) — 이 함수가 뜨는 시간과 5초 응답에 영향을 주지 않게.
//   - 자동 처리가 실패하거나 끊겨도 받은 글은 이미 저장돼 있다. 다음 글이 오거나 화면이 열리면 다시 처리된다.
//
// 환경변수(선택):
//   ORDERNOTE_KAKAO_RATE_PER_MIN — 토큰 하나당 분당 수신 건수. 기본 60
//   ORDERNOTE_AUTO               — off 이면 자동 처리를 하지 않는다(2단계처럼 받아서 쌓아 두기만 한다)
import { withSupabase } from "@supabase/server";
import { handleKakaoIn, MAX_REQUEST_BYTES, sha256Hex, tokenFromPath } from "../_shared/kakao-in-core.mjs";

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });

// Supabase Edge Functions 의 백그라운드 작업. 로컬 Deno 에는 없다(그때는 그냥 뒤에서 돈다).
declare const EdgeRuntime: { waitUntil?: (p: Promise<unknown>) => void } | undefined;
function background(task: () => Promise<unknown>) {
  const p = task().catch(() => console.error("kakao-in: auto_failed"));     // 사유 이름만. 받은 글·토큰은 남기지 않는다
  try { if (typeof EdgeRuntime !== "undefined" && EdgeRuntime?.waitUntil) EdgeRuntime.waitUntil(p); } catch { /* 없으면 그냥 뒤에서 돈다 */ }
}

/** 본문을 상한까지만 읽는다. 넘으면 null. */
async function readBody(req: Request, maxBytes: number): Promise<string | null> {
  if (Number(req.headers.get("content-length") || 0) > maxBytes) return null;
  if (!req.body) return "";
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) { await reader.cancel(); return null; }
    chunks.push(value);
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) { all.set(c, at); at += c.byteLength; }
  return new TextDecoder().decode(all);
}

export default {
  // cors: 'disabled' — 브라우저가 부르는 함수가 아니다(카카오 서버가 부른다)
  fetch: withSupabase({ auth: "none", cors: "disabled" }, async (req, ctx) => {
    if (req.method !== "POST") return json(405, { error: "method_not_allowed" });
    const raw = await readBody(req, MAX_REQUEST_BYTES);
    if (raw === null) return json(413, { error: "too_large" });

    const admin = ctx.supabaseAdmin;       // RLS 를 거치지 않는 서버 전용 클라이언트. kakao_receive 하나만 부른다(유통사는 토큰 해시로 DB 가 정한다)
    const db = {
      async receive(a: { tokenHash: string; senderKey: string; plusfriendKey: string | null; isFriend: boolean | null; text: string; kind: string; ratePerMin: number }) {
        const { data, error } = await admin.rpc("kakao_receive", {
          p_token_hash: a.tokenHash, p_sender_key: a.senderKey, p_text: a.text, p_kind: a.kind,
          p_plusfriend_key: a.plusfriendKey, p_is_friend: a.isFriend, p_rate_per_min: a.ratePerMin,
        });
        if (error) throw new Error("kakao_receive failed");     // 사유는 아래 log 가 'db_error' 로만 남긴다
        return data;
      },
    };
    const env = Deno.env.toObject();
    const pathname = new URL(req.url).pathname;
    const out = await handleKakaoIn({
      method: req.method, pathname, rawBody: raw, db, env,
      log: (code: string) => console.error("kakao-in:", code),
    });
    const res = json(out.status, out.body);
    // 새로 저장됐을 때만(같은 요청이 다시 온 것은 제외) 자동 처리를 건다. 답장은 이미 만들어졌고, 아래 작업을 기다리지 않는다.
    const token = out.stored ? tokenFromPath(pathname) : null;
    if (token && !/^(off|0|false|no)$/i.test((env.ORDERNOTE_AUTO || "").trim())) {
      background(async () => {
        const { runAutoDeno } = await import("../_shared/auto-deno.ts");
        await runAutoDeno({ admin, by: { tokenHash: await sha256Hex(token) }, env });
      });
    }
    return res;
  }),
};
