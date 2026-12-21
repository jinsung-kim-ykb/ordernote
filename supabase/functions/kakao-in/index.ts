// Edge Function: kakao-in — 유통사의 카카오톡 채널(챗봇 스킬)로 들어온 글을 받아 저장하고, 고정 문구로 바로 답한다.
//
//   POST /functions/v1/kakao-in/<유통사별 수신 토큰>
//   요청: 카카오 챗봇 스킬 요청(userRequest.utterance = 보낸 글, userRequest.user.id = 발신자 키)
//   응답: { "version": "2.0", "template": { "outputs": [ { "simpleText": { "text": "주문 접수했습니다. 확인 후 안내드리겠습니다." } } ] } }
//
// 카카오 서버는 Supabase 로그인 토큰을 보내지 않는다. 그래서 플랫폼의 JWT 검사를 끄고(supabase/config.toml 의 verify_jwt = false,
// withSupabase auth: 'none'), 주소에 든 수신 토큰으로만 인증한다. 토큰은 오더노트 설정 화면에서 대표가 만든다(DB 에는 해시만 있다).
// 알맹이는 ../_shared/kakao-in-core.mjs — AI 도 외부 호출도 없이 DB 함수 kakao_receive 한 번만 부른다(5초 안에 답해야 한다).
//
// 로그에는 사유 이름만 남긴다. 수신 토큰(주소)과 받은 글은 남기지 않는다.
//
// 환경변수(선택): ORDERNOTE_KAKAO_RATE_PER_MIN — 토큰 하나당 분당 수신 건수. 기본 60
import { withSupabase } from "@supabase/server";
import { handleKakaoIn, MAX_REQUEST_BYTES } from "../_shared/kakao-in-core.mjs";

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });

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
    const out = await handleKakaoIn({
      method: req.method, pathname: new URL(req.url).pathname, rawBody: raw, db, env: Deno.env.toObject(),
      log: (code: string) => console.error("kakao-in:", code),
    });
    return json(out.status, out.body);
  }),
};
