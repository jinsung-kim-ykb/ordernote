// 오더노트 서버 연결 설정.
//
// 두 값이 비어 있으면 지금까지처럼 서버·로그인 없이 이 브라우저(localStorage)에만 저장한다.
// 두 값을 채우면 로그인 화면이 뜨고, 데이터는 Supabase 에 유통사 단위로 저장된다.
//
//   supabaseUrl : Supabase 대시보드 → Project Settings → Data API → Project URL   (예: https://abcdefghijkl.supabase.co)
//   supabaseKey : Supabase 대시보드 → Project Settings → API Keys → Publishable key (sb_publishable_… 로 시작)
//
// 여기에는 "공개용(publishable)" 키만 넣는다. 브라우저에 그대로 내려가는 파일이다.
// secret 키(sb_secret_…)·service_role 키·Anthropic API 키는 절대 넣지 않는다(그건 Supabase 비밀값으로만 둔다).
window.ORDERNOTE_CONFIG = Object.assign({
  supabaseUrl: "",
  supabaseKey: "",
}, window.ORDERNOTE_CONFIG || {});
