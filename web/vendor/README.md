# 브라우저용 번들 (CDN 없이 GitHub Pages에서 동작하도록 저장소에 포함)
- anthropic-sdk.mjs: @anthropic-ai/sdk 0.135.0, esbuild 0.28.2 로 ESM 번들 (`export { default } from "@anthropic-ai/sdk"`)
- exceljs.min.js: exceljs 4.4.0 dist/exceljs.min.js
- supabase.js: @supabase/supabase-js 2.120.1 dist/umd/supabase.js (MIT). 전역 `supabase.createClient`.
  서버 설정(web/config.js)이 있을 때만 web/account.js 가 불러온다. 갱신: `npm pack @supabase/supabase-js` 후 같은 경로의 파일로 교체.
