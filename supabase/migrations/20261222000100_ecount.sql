-- 오더노트 4단계: 이카운트에 직접 입력
--
--  * ecount_connections: 유통사별 이카운트 연결(회사코드·사용자 ID·테스트/실서버·호출 간격과 연속 오류·실행 자리표). 유통사당 한 행.
--  * ecount_secrets:     API 인증키와 SESSION_ID 의 **암호문**. 서버 함수만 읽는다. 브라우저 역할은 이 표를 읽을 수 없다.
--  * ecount_slips:       보낸(보내려던) 전표 한 건이 한 행 — 무엇을 언제 누가 보냈고 전표번호가 무엇인지. 중복 전표를 막는 근거이기도 하다.
--  * ecount_calls:       이카운트를 부른 기록(종류·성공 여부·오류 이름·걸린 시간). 인증키·SESSION_ID·주문 내용은 남기지 않는다.
--
-- 원칙 (1~3단계와 같다)
--  * 모든 테이블에 RLS 를 켠다. 브라우저(authenticated)는 테이블에 직접 쓰지 못한다. 쓰기는 전부 아래 함수(RPC)로만 한다.
--  * 연결 설정은 대표만 바꾼다. 인증키는 서버 함수(ecount)가 암호화해서 넘긴 암호문만 저장한다 — 평문 키는 DB 에 오지 않는다.
--  * 이카운트를 부르는 일은 서버 함수만 한다. 그때 쓰는 함수(ecount_context · ecount_begin_send …)는 service_role 만 실행할 수 있고,
--    유통사는 서버 함수가 검증한 로그인 사용자 ID 로 DB 가 정한다(인자로 유통사 번호를 받아 남의 연결을 쓰는 길이 없다).
--  * 같은 내용을 두 번 보내지 않는다: 유통사 단위 자리표(한 번에 한 전송) + 순번(seq)이 같을 때만 자리를 잡는 조건부 저장.
--    보내기 전에 '보내는 중' 행을 먼저 적는다 → 응답을 못 받았으면 '보냈는지 알 수 없음'으로 남고, 사람이 확인하기 전에는 다시 보내지 않는다.
--  * 유통사를 지우면 on delete cascade 로 연결·인증키·전송 기록이 함께 지워진다. 연결을 지우면 인증키도 지워진다.
--  * 기존 표의 데이터를 지우거나 바꾸지 않는다.

-- ------------------------------------------------------------ 테이블
create table public.ecount_connections (
  org_id uuid primary key references public.orgs (id) on delete cascade,
  env text not null default 'test' check (env in ('test', 'prod')),            -- test = 이카운트 테스트 서버(기본), prod = 실서버
  com_code text not null check (com_code ~ '^[0-9A-Za-z_-]{1,20}$'),            -- 회사코드
  user_id text not null check (char_length(user_id) between 1 and 60 and user_id !~ '[[:cntrl:]]'),
  key_tail text not null default '' check (char_length(key_tail) <= 4),        -- 인증키 끝 4자(화면에서 "어느 키인지" 알아보는 용도)
  item_code_mode text not null default 'erp' check (item_code_mode in ('erp', 'item')),   -- erp = 이카운트 코드 칸에 적은 품목만 보낸다, item = 없으면 품목코드를 쓴다
  zone text check (zone is null or zone ~ '^[0-9A-Za-z]{1,10}$'),               -- Zone 조회 결과(다시 쓴다)
  zone_at timestamptz,             -- 마지막으로 Zone 을 부른 시각
  login_at timestamptz,            -- 마지막으로 로그인을 부른 시각(성공·실패 모두)
  session_at timestamptz,          -- 지금 저장해 둔 SESSION_ID 를 받은 시각. null = 없음
  save_at timestamptz,             -- 마지막으로 저장 API 를 부른 시각
  errors integer not null default 0,        -- 이어진 오류 수(성공하면 0)
  halted_at timestamptz,           -- 오류가 이어져 멈춘 시각. null = 멈추지 않음
  halt_reason text,
  tested_at timestamptz, test_ok boolean, test_error text,    -- 마지막 연결 시험
  seq bigint not null default 0,   -- 전송 기록이 바뀔 때마다 +1. 계획을 세운 뒤 바뀌었으면 자리를 주지 않는다
  lease_id uuid, lease_until timestamptz, lease_batch uuid,    -- 지금 보내는 중인 전송
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  updated_by uuid
);

create table public.ecount_secrets (
  org_id uuid primary key references public.ecount_connections (org_id) on delete cascade,
  key_cipher text not null check (char_length(key_cipher) between 20 and 2000),          -- 암호화된 API 인증키
  session_cipher text check (session_cipher is null or char_length(session_cipher) <= 4000),   -- 암호화된 SESSION_ID
  updated_at timestamptz not null default now()
);

create table public.ecount_slips (
  id bigint generated always as identity primary key,
  org_id uuid not null references public.orgs (id) on delete cascade,
  env text not null check (env in ('test', 'prod')),
  batch_id uuid not null,          -- 한 번의 전송(이카운트 저장 호출 한 번)
  io_date date not null,           -- 납품일(전표 일자)
  client_name text not null check (char_length(client_name) between 1 and 60),
  client_code text not null check (char_length(client_code) between 1 and 30),
  kind text not null default 'new' check (kind in ('new', 'added', 'forced')),   -- new = 처음, added = 보낸 뒤 늘어난 줄만, forced = 사람이 "다시 보내기"
  lines jsonb not null check (jsonb_typeof(lines) = 'array'),                    -- [{ code, prod_cd, name, spec, qty, note }]
  line_count integer not null check (line_count between 1 and 300),
  status text not null default 'sending' check (status in ('sending', 'sent', 'failed', 'unknown', 'void')),
    -- sending = 보내는 중, sent = 전표가 만들어짐, failed = 이카운트가 거절함(전표 없음), unknown = 보냈는지 알 수 없음, void = 사람이 "전표 없음"을 확인함
  slip_no text check (slip_no is null or char_length(slip_no) <= 60),
  error text,                      -- 오류 이름
  detail text,                     -- 이카운트가 알려 준 실패 사유(인증 정보는 지우고 넣는다)
  sent_by uuid,
  sent_by_name text not null default '',
  created_at timestamptz not null default now(),
  finished_at timestamptz,
  resolved_by uuid, resolved_by_name text, resolved_at timestamptz             -- '알 수 없음'을 사람이 확인한 기록
);
create index ecount_slips_lookup_idx on public.ecount_slips (org_id, env, io_date, client_name);
create index ecount_slips_recent_idx on public.ecount_slips (org_id, created_at desc);

create table public.ecount_calls (
  id bigint generated always as identity primary key,
  org_id uuid not null references public.orgs (id) on delete cascade,
  at timestamptz not null default now(),
  env text,
  kind text not null check (kind in ('zone', 'login', 'save')),
  ok boolean not null,
  error text,
  http_status integer,
  duration_ms integer,
  batch_id uuid,
  user_id uuid
);
create index ecount_calls_org_at_idx on public.ecount_calls (org_id, at desc);

-- ------------------------------------------------------------ RLS
alter table public.ecount_connections enable row level security;
alter table public.ecount_secrets enable row level security;
alter table public.ecount_slips enable row level security;
alter table public.ecount_calls enable row level security;

-- 연결과 인증키: 정책이 하나도 없고 권한도 주지 않는다 → 브라우저 역할은 조회 자체를 못 한다. 화면은 ecount_settings() 가 주는 것만 본다.
-- 전송 기록·호출 기록: 자기 유통사 행을 읽기만 한다.
create policy ecount_slips_select_own on public.ecount_slips for select to authenticated
  using (org_id = (select app_private.current_org()));
create policy ecount_calls_select_own on public.ecount_calls for select to authenticated
  using (org_id = (select app_private.current_org()));

revoke all on public.ecount_connections, public.ecount_secrets, public.ecount_slips, public.ecount_calls from anon, authenticated;
grant select on public.ecount_slips, public.ecount_calls to authenticated;
grant all on public.ecount_connections, public.ecount_secrets, public.ecount_slips, public.ecount_calls to service_role;

-- ------------------------------------------------------------ 도우미
-- 오류가 이만큼 이어지면 멈추고 사람에게 알린다.
create function app_private.ecount_max_errors() returns integer
language sql immutable set search_path = '' as $$ select 3 $$;

-- 한 시간 안의 오류가 이만큼이면 "다시 켜기"를 눌러도 더 부르지 않는다(이카운트 쪽 차단 — 1시간 30번이라고 알려져 있다 — 보다 훨씬 앞에서 멈춘다).
create function app_private.ecount_max_errors_per_hour() returns integer
language sql immutable set search_path = '' as $$ select 15 $$;

-- 화면에 보여 줄 연결 상태. 인증키·SESSION_ID·암호문은 들어가지 않는다. 회사코드·사용자 ID·키 끝자리는 대표에게만.
-- 주의: security definer 가 아니다. 아래 RPC(유통사를 정한 뒤) 안에서만 쓰이고, 브라우저 역할이 직접 부르면 표 권한에 막힌다.
create function app_private.ecount_settings_json(p_org uuid, p_owner boolean) returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_build_object(
    'connected', c.org_id is not null,
    'env', c.env,
    'item_code_mode', coalesce(c.item_code_mode, 'erp'),
    'com_code', case when p_owner then c.com_code end,
    'user_id', case when p_owner then c.user_id end,
    'key_tail', case when p_owner then c.key_tail end,
    'tested_at', c.tested_at, 'test_ok', c.test_ok, 'test_error', c.test_error,
    'has_session', c.session_at is not null,
    'halted', c.halted_at is not null, 'halted_at', c.halted_at, 'halt_reason', c.halt_reason,
    'errors', coalesce(c.errors, 0), 'max_errors', app_private.ecount_max_errors(),
    'errors_last_hour', (select count(*) from public.ecount_calls x where x.org_id = p_org and not x.ok and x.at > now() - interval '1 hour'),
    'max_errors_per_hour', app_private.ecount_max_errors_per_hour(),
    'unknown', (select count(*) from public.ecount_slips s where s.org_id = p_org and s.env = c.env and s.status = 'unknown'),
    'updated_at', c.updated_at,
    'is_owner', p_owner)
  from (select 1) one left join public.ecount_connections c on c.org_id = p_org
$$;

-- '보내는 중'으로 남은 행 정리: 그 전송의 자리표가 더 이상 살아 있지 않으면(함수가 중간에 끊겼다) '보냈는지 알 수 없음'으로 바꾼다.
-- 다시 보내지 않는다 — 사람이 이카운트 화면에서 확인한다. 끝난 자리표도 여기서 비운다.
create function app_private.ecount_sweep(p_org uuid) returns void
language plpgsql set search_path = '' as $$
begin
  update public.ecount_slips s
     set status = 'unknown', error = 'interrupted', finished_at = now()
   where s.org_id = p_org and s.status = 'sending'
     and not exists (select 1 from public.ecount_connections c
                      where c.org_id = p_org and c.lease_batch = s.batch_id and c.lease_until > now());
  update public.ecount_connections
     set lease_id = null, lease_until = null, lease_batch = null
   where org_id = p_org and lease_until is not null and lease_until <= now();
end $$;

-- ------------------------------------------------------------ 서버 전용: 연결 저장 (대표만)
-- 서버 함수가 로그인 사용자를 검증하고, 인증키를 암호화해서 넘긴다. p_key_cipher 가 null 이면 저장된 키를 그대로 둔다.
-- 회사코드·사용자 ID·서버·키 중 하나라도 바뀌면 저장해 둔 SESSION_ID 와 연결 시험 결과를 지우고, 멈춤 상태를 푼다(사람이 설정을 고쳤다).
-- 호출 간격을 재는 시각(login_at · zone_at · save_at)은 지우지 않는다 — 키를 고쳐도 이카운트의 호출 제한은 그대로다.
--  돌려주는 값: { ok: true, settings } | { ok: false, reason: 'no_org' | 'owner_only' | 'invalid_input' | 'key_required' }
create function public.ecount_save_connection(
  p_user uuid, p_com_code text, p_user_id text, p_env text default 'test', p_item_code_mode text default 'erp',
  p_key_cipher text default null, p_key_tail text default null
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_org uuid; v_role text;
  c public.ecount_connections;
  v_com text := btrim(coalesce(p_com_code, ''));
  v_uid text := btrim(coalesce(p_user_id, ''));
  v_env text := coalesce(p_env, 'test');
  v_mode text := coalesce(p_item_code_mode, 'erp');
  v_changed boolean;
begin
  select org_id, role into v_org, v_role from public.members where user_id = p_user;
  if v_org is null then return jsonb_build_object('ok', false, 'reason', 'no_org'); end if;
  if v_role <> 'owner' then return jsonb_build_object('ok', false, 'reason', 'owner_only'); end if;
  if v_com !~ '^[0-9A-Za-z_-]{1,20}$' or char_length(v_uid) not between 1 and 60 or v_uid ~ '[[:cntrl:]]'
     or v_env not in ('test', 'prod') or v_mode not in ('erp', 'item')
     or (p_key_cipher is not null and char_length(p_key_cipher) not between 20 and 2000)
     or (p_key_cipher is not null and char_length(coalesce(p_key_tail, '')) > 4) then
    return jsonb_build_object('ok', false, 'reason', 'invalid_input');
  end if;

  select * into c from public.ecount_connections where org_id = v_org for update;
  if not found then
    if p_key_cipher is null then return jsonb_build_object('ok', false, 'reason', 'key_required'); end if;
    -- 순번(seq)은 지금 시각에서 시작한다: 연결을 지웠다가 다시 만들어도 예전 순번과 겹치지 않게(그 사이에 세운 계획이 통과하지 못하게)
    insert into public.ecount_connections (org_id, env, com_code, user_id, key_tail, item_code_mode, updated_by, seq)
      values (v_org, v_env, v_com, v_uid, coalesce(p_key_tail, ''), v_mode, p_user, floor(extract(epoch from clock_timestamp()) * 1000)::bigint);
    insert into public.ecount_secrets (org_id, key_cipher) values (v_org, p_key_cipher);
  else
    v_changed := c.com_code <> v_com or c.user_id <> v_uid or c.env <> v_env or p_key_cipher is not null;
    update public.ecount_connections
       set env = v_env, com_code = v_com, user_id = v_uid, item_code_mode = v_mode,
           key_tail = case when p_key_cipher is not null then coalesce(p_key_tail, '') else key_tail end,
           zone = case when c.com_code <> v_com or c.env <> v_env then null else zone end,
           session_at = case when v_changed then null else session_at end,
           tested_at = case when v_changed then null else tested_at end,
           test_ok = case when v_changed then null else test_ok end,
           test_error = case when v_changed then null else test_error end,
           errors = case when v_changed then 0 else errors end,
           halted_at = case when v_changed then null else halted_at end,
           halt_reason = case when v_changed then null else halt_reason end,
           updated_at = now(), updated_by = p_user
     where org_id = v_org;
    if p_key_cipher is not null then
      update public.ecount_secrets set key_cipher = p_key_cipher, session_cipher = null, updated_at = now() where org_id = v_org;
    elsif v_changed then
      update public.ecount_secrets set session_cipher = null, updated_at = now() where org_id = v_org;
    end if;
  end if;
  return jsonb_build_object('ok', true, 'settings', app_private.ecount_settings_json(v_org, true));
end $$;

-- ------------------------------------------------------------ 서버 전용: 일을 시작할 때 읽는 것
-- 로그인 사용자의 유통사·역할·연결(암호문 포함)·호출 간격을 재는 값. p_with_data 이면 검증에 쓸 작업공간·오늘 작업과,
-- p_dates 의 날짜에 이미 보낸(보내는 중·보냈는지 모르는 것 포함) 전표도 같이 준다.
-- 시각 비교는 전부 DB 시계로 한다(…_age_s = 그 일이 있은 뒤 지난 초. null = 한 적 없음).
create function public.ecount_context(p_user uuid, p_with_data boolean default false, p_dates date[] default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_org uuid; v_role text; v_name text;
  c public.ecount_connections;
  s public.ecount_secrets;
  v jsonb;
begin
  select m.org_id, m.role, coalesce(nullif(m.display_name, ''), nullif(split_part(m.email, '@', 1), ''), '담당자')
    into v_org, v_role, v_name from public.members m where m.user_id = p_user;
  if v_org is null then return jsonb_build_object('ok', false, 'reason', 'no_org'); end if;
  perform app_private.ecount_sweep(v_org);
  select * into c from public.ecount_connections where org_id = v_org;
  if found then select * into s from public.ecount_secrets where org_id = v_org; end if;
  v := jsonb_build_object(
    'ok', true, 'org_id', v_org, 'role', v_role, 'name', v_name,
    'settings', app_private.ecount_settings_json(v_org, v_role = 'owner'),
    'errors_last_hour', (select count(*) from public.ecount_calls x where x.org_id = v_org and not x.ok and x.at > now() - interval '1 hour'),
    'max_errors_per_hour', app_private.ecount_max_errors_per_hour(),
    'connection', case when c.org_id is null then null else jsonb_build_object(
        'env', c.env, 'com_code', c.com_code, 'user_id', c.user_id, 'item_code_mode', c.item_code_mode, 'zone', c.zone,
        'zone_age_s', extract(epoch from now() - c.zone_at), 'login_age_s', extract(epoch from now() - c.login_at),
        'save_age_s', extract(epoch from now() - c.save_at), 'session_age_s', extract(epoch from now() - c.session_at),
        'errors', c.errors, 'halted', c.halted_at is not null, 'halt_reason', c.halt_reason,
        'seq', c.seq, 'busy', c.lease_until is not null and c.lease_until > now(),
        'key_cipher', s.key_cipher, 'session_cipher', case when c.session_at is null then null else s.session_cipher end) end);
  if coalesce(p_with_data, false) then
    v := v || jsonb_build_object(
      'workspace', (select data from public.workspaces where org_id = v_org),
      'session', (select data from public.sessions where org_id = v_org),
      'today', to_char(now() at time zone 'Asia/Seoul', 'YYYY-MM-DD'),
      'priors', case when c.org_id is null then '[]'::jsonb else coalesce((
        select jsonb_agg(jsonb_build_object(
            'id', p.id, 'date', p.io_date, 'client', p.client_name, 'status', p.status, 'kind', p.kind, 'lines', p.lines,
            'slip_no', p.slip_no, 'at', p.created_at, 'by', p.sent_by_name) order by p.id)
          from public.ecount_slips p
         where p.org_id = v_org and p.env = c.env and p.io_date = any (coalesce(p_dates, '{}'::date[]))
           and p.status in ('sending', 'sent', 'unknown')), '[]'::jsonb) end);
  end if;
  return v;
end $$;

-- ------------------------------------------------------------ 서버 전용: 이카운트 호출 간격 · 호출 기록 · 연속 오류
-- Zone · 로그인 · 저장을 부르기 직전에 부른다. 같은 종류를 마지막으로 부른 뒤 p_gap_seconds 가 지났을 때만 허락하고, 허락하면서 "지금 불렀다"고 적는다(한 번에).
--  돌려주는 값: { ok: true } | { ok: false, reason: 'not_connected' | 'halted' | 'wait', wait_s }
create function public.ecount_claim_call(p_org uuid, p_kind text, p_gap_seconds integer) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  c public.ecount_connections;
  v_last timestamptz;
  v_gap interval := make_interval(secs => least(greatest(coalesce(p_gap_seconds, 0), 0), 86400));
begin
  if p_kind is null or p_kind not in ('zone', 'login', 'save') then return jsonb_build_object('ok', false, 'reason', 'invalid_input'); end if;
  select * into c from public.ecount_connections where org_id = p_org for update;
  if not found then return jsonb_build_object('ok', false, 'reason', 'not_connected'); end if;
  if c.halted_at is not null then return jsonb_build_object('ok', false, 'reason', 'halted'); end if;
  v_last := case p_kind when 'zone' then c.zone_at when 'login' then c.login_at else c.save_at end;
  if v_last is not null and v_last + v_gap > now() then
    return jsonb_build_object('ok', false, 'reason', 'wait', 'wait_s', ceil(extract(epoch from v_last + v_gap - now()))::integer);
  end if;
  update public.ecount_connections
     set zone_at = case when p_kind = 'zone' then now() else zone_at end,
         login_at = case when p_kind = 'login' then now() else login_at end,
         save_at = case when p_kind = 'save' then now() else save_at end
   where org_id = p_org;
  return jsonb_build_object('ok', true);
end $$;

-- 이카운트 호출이 끝난 뒤 부른다: 호출 기록을 남기고, 이어진 오류를 센다. 정해 둔 횟수만큼 이어지면 멈춘다(halted).
--  p_patch: { zone: 'CC' }                 Zone 조회 결과(성공했을 때)
--           { session_cipher: '…' }        로그인 성공: 암호화한 SESSION_ID 를 저장한다. 로그인 실패면 저장된 것을 지운다
--           { clear_session: true }        저장 호출이 "세션 만료"로 거절됐다
--           { test: true, test_error }     연결 시험으로 부른 호출이다 → 시험 결과를 적는다
--  돌려주는 값: { errors, halted }
create function public.ecount_note_call(
  p_org uuid, p_kind text, p_ok boolean, p_error text default null, p_http integer default null, p_ms integer default null,
  p_patch jsonb default null, p_user uuid default null, p_batch uuid default null
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  m jsonb := case when jsonb_typeof(p_patch) = 'object' then p_patch else '{}'::jsonb end;
  c public.ecount_connections;
  v_ok boolean := coalesce(p_ok, false);
  v_err text := nullif(left(coalesce(p_error, ''), 40), '');
  v_zone text := m ->> 'zone';
  v_clear boolean := (p_kind = 'login' and not v_ok) or coalesce((m ->> 'clear_session')::boolean, false);
begin
  if p_kind is null or p_kind not in ('zone', 'login', 'save') then return jsonb_build_object('ok', false, 'reason', 'invalid_input'); end if;
  select * into c from public.ecount_connections where org_id = p_org for update;
  if not found then return jsonb_build_object('ok', false, 'reason', 'not_connected'); end if;
  insert into public.ecount_calls (org_id, env, kind, ok, error, http_status, duration_ms, batch_id, user_id)
    values (p_org, c.env, p_kind, v_ok, v_err, p_http, p_ms, p_batch, p_user);
  update public.ecount_connections
     set errors = case when v_ok then 0 else errors + 1 end,
         halted_at = case when not v_ok and errors + 1 >= app_private.ecount_max_errors() and halted_at is null then now() else halted_at end,
         halt_reason = case when not v_ok and errors + 1 >= app_private.ecount_max_errors() and halted_at is null then coalesce(v_err, 'error') else halt_reason end,
         zone = case when p_kind = 'zone' and v_ok and v_zone ~ '^[0-9A-Za-z]{1,10}$' then v_zone else zone end,
         session_at = case when p_kind = 'login' and v_ok and m ? 'session_cipher' then now() when v_clear then null else session_at end,
         tested_at = case when coalesce((m ->> 'test')::boolean, false) then now() else tested_at end,
         test_ok = case when coalesce((m ->> 'test')::boolean, false) then v_ok else test_ok end,
         test_error = case when coalesce((m ->> 'test')::boolean, false) then (case when v_ok then null else coalesce(nullif(left(m ->> 'test_error', 40), ''), v_err, 'error') end) else test_error end,
         updated_at = now()
   where org_id = p_org
   returning * into c;
  if p_kind = 'login' and v_ok and m ? 'session_cipher' then
    update public.ecount_secrets set session_cipher = left(m ->> 'session_cipher', 4000), updated_at = now() where org_id = p_org;
  elsif v_clear then
    update public.ecount_secrets set session_cipher = null, updated_at = now() where org_id = p_org;
  end if;
  return jsonb_build_object('ok', true, 'errors', c.errors, 'halted', c.halted_at is not null);
end $$;

-- 연결 시험이 이카운트를 부르지 않고 끝났을 때(저장해 둔 로그인 결과를 다시 썼다) 시험 결과만 적는다.
create function public.ecount_note_test(p_org uuid, p_ok boolean, p_error text default null) returns void
language sql security definer set search_path = '' as $$
  update public.ecount_connections
     set tested_at = now(), test_ok = coalesce(p_ok, false), test_error = case when coalesce(p_ok, false) then null else nullif(left(coalesce(p_error, 'error'), 40), '') end
   where org_id = p_org
$$;

-- ------------------------------------------------------------ 서버 전용: 전송 시작 · 끝
-- 전송 시작. 한 트랜잭션에서: 멈춤·다른 전송·순번·호출 간격을 확인하고 → '보내는 중' 행을 적고 → 자리표를 잡는다.
--  p_seq   : 서버 함수가 계획을 세울 때 본 순번(ecount_context 의 connection.seq). 그 사이 전송 기록이 바뀌었으면 자리를 주지 않는다(stale)
--            → 서버 함수는 다시 읽고 계획을 다시 세운다. 그래서 두 사람이 동시에 눌러도 같은 줄이 두 번 나가지 않는다.
--  p_slips : [{ date, client, client_code, kind, lines: [{ code, prod_cd, name, spec, qty, note }] }]   한 번의 저장 호출로 보낼 전표들(줄 합계 300 이하)
--  돌려주는 값: { ok: true, batch_id, lease, ids: [행 번호 …] }
--             { ok: false, reason: 'no_org' | 'not_connected' | 'halted' | 'busy' | 'stale' | 'wait' | 'invalid_input', wait_s }
create function public.ecount_begin_send(p_user uuid, p_seq bigint, p_slips jsonb, p_gap_seconds integer default 10, p_lease_seconds integer default 120) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_org uuid; v_name text;
  c public.ecount_connections;
  o jsonb;
  v_gap interval := make_interval(secs => least(greatest(coalesce(p_gap_seconds, 10), 0), 86400));
  v_batch uuid := gen_random_uuid();
  v_lease uuid := gen_random_uuid();
  v_ids bigint[] := '{}';
  v_id bigint;
  v_total integer := 0;
  v_n integer;
begin
  select m.org_id, coalesce(nullif(m.display_name, ''), nullif(split_part(m.email, '@', 1), ''), '담당자')
    into v_org, v_name from public.members m where m.user_id = p_user;
  if v_org is null then return jsonb_build_object('ok', false, 'reason', 'no_org'); end if;
  select * into c from public.ecount_connections where org_id = v_org for update;
  if not found then return jsonb_build_object('ok', false, 'reason', 'not_connected'); end if;
  perform app_private.ecount_sweep(v_org);
  select * into c from public.ecount_connections where org_id = v_org;
  if c.halted_at is not null then return jsonb_build_object('ok', false, 'reason', 'halted'); end if;
  if c.lease_until is not null and c.lease_until > now() then return jsonb_build_object('ok', false, 'reason', 'busy'); end if;
  if c.seq is distinct from p_seq then return jsonb_build_object('ok', false, 'reason', 'stale'); end if;
  if c.save_at is not null and c.save_at + v_gap > now() then
    return jsonb_build_object('ok', false, 'reason', 'wait', 'wait_s', ceil(extract(epoch from c.save_at + v_gap - now()))::integer);
  end if;
  if p_slips is null or jsonb_typeof(p_slips) <> 'array' or jsonb_array_length(p_slips) not between 1 and 300 then
    return jsonb_build_object('ok', false, 'reason', 'invalid_input');
  end if;
  for o in select * from jsonb_array_elements(p_slips) loop
    v_n := case when jsonb_typeof(o -> 'lines') = 'array' then jsonb_array_length(o -> 'lines') else 0 end;
    v_total := v_total + v_n;
    if v_n < 1 or v_total > 300 or (o ->> 'date') is null or (o ->> 'date') !~ '^\d{4}-\d{2}-\d{2}$'
       or char_length(coalesce(o ->> 'client', '')) not between 1 and 60 or char_length(coalesce(o ->> 'client_code', '')) not between 1 and 30
       or coalesce(o ->> 'kind', 'new') not in ('new', 'added', 'forced') then
      return jsonb_build_object('ok', false, 'reason', 'invalid_input');
    end if;
  end loop;
  -- 검증을 모두 통과한 뒤에만 행을 넣는다(일부만 들어간 채로 돌아가는 일이 없게 검증과 넣기를 나눴다).
  for o in select * from jsonb_array_elements(p_slips) loop
    insert into public.ecount_slips (org_id, env, batch_id, io_date, client_name, client_code, kind, lines, line_count, status, sent_by, sent_by_name)
      values (v_org, c.env, v_batch, (o ->> 'date')::date, o ->> 'client', o ->> 'client_code', coalesce(o ->> 'kind', 'new'),
              o -> 'lines', jsonb_array_length(o -> 'lines'), 'sending', p_user, v_name)
      returning id into v_id;
    v_ids := v_ids || v_id;
  end loop;
  update public.ecount_connections
     set seq = seq + 1, save_at = now(), lease_id = v_lease, lease_batch = v_batch,
         lease_until = now() + make_interval(secs => least(greatest(coalesce(p_lease_seconds, 120), 10), 600))
   where org_id = v_org;
  return jsonb_build_object('ok', true, 'org_id', v_org, 'batch_id', v_batch, 'lease', v_lease, 'ids', to_jsonb(v_ids), 'env', c.env);
end $$;

-- 보내는 동안 자리표를 늘린다(세션이 만료돼 다시 로그인하고 기다리는 경우). 내 자리표가 아니면 false.
create function public.ecount_hold(p_org uuid, p_lease uuid, p_seconds integer default 120) returns boolean
language plpgsql security definer set search_path = '' as $$
begin
  update public.ecount_connections
     set lease_until = now() + make_interval(secs => least(greatest(coalesce(p_seconds, 120), 10), 600))
   where org_id = p_org and lease_id = p_lease and lease_until > now();
  return found;
end $$;

-- 전송 끝: 전표마다 결과를 적고 자리표를 내놓는다.
--  p_results: [{ id, status: 'sent' | 'failed' | 'unknown', slip_no, error, detail }]
-- 그 전송(batch)의 행 중 아직 '보내는 중'인 것만 고친다. 자리표가 이미 끝나 '알 수 없음(interrupted)'으로 정리된 행도,
-- 사람이 아직 확인하지 않았으면 이카운트가 준 확실한 결과로 고친다(모르는 채로 두는 것보다 낫다).
create function public.ecount_finish_send(p_org uuid, p_batch uuid, p_lease uuid, p_results jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  r jsonb;
  v_n integer := 0; v_one integer;
  v_status text;
begin
  if p_results is null or jsonb_typeof(p_results) <> 'array' then return jsonb_build_object('ok', false, 'reason', 'invalid_input'); end if;
  perform 1 from public.ecount_connections where org_id = p_org for update;
  for r in select * from jsonb_array_elements(p_results) loop
    v_status := r ->> 'status';
    if v_status is null or v_status not in ('sent', 'failed', 'unknown') or (r ->> 'id') is null or (r ->> 'id') !~ '^\d{1,18}$' then
      return jsonb_build_object('ok', false, 'reason', 'invalid_input');
    end if;
  end loop;
  for r in select * from jsonb_array_elements(p_results) loop
    update public.ecount_slips
       set status = r ->> 'status',
           slip_no = case when r ->> 'status' = 'sent' then nullif(left(coalesce(r ->> 'slip_no', ''), 60), '') else null end,
           error = nullif(left(coalesce(r ->> 'error', ''), 40), ''),
           detail = nullif(left(coalesce(r ->> 'detail', ''), 300), ''),
           finished_at = now()
     where id = (r ->> 'id')::bigint and org_id = p_org and batch_id = p_batch
       and (status = 'sending' or (status = 'unknown' and error = 'interrupted' and resolved_at is null));
    get diagnostics v_one = row_count;
    v_n := v_n + v_one;
  end loop;
  update public.ecount_connections
     set seq = seq + 1,
         lease_id = case when lease_id = p_lease then null else lease_id end,
         lease_until = case when lease_id = p_lease then null else lease_until end,
         lease_batch = case when lease_id = p_lease then null else lease_batch end
   where org_id = p_org;
  return jsonb_build_object('ok', true, 'applied', v_n);
end $$;

revoke all on function
  public.ecount_save_connection(uuid, text, text, text, text, text, text), public.ecount_context(uuid, boolean, date[]),
  public.ecount_claim_call(uuid, text, integer), public.ecount_note_call(uuid, text, boolean, text, integer, integer, jsonb, uuid, uuid),
  public.ecount_note_test(uuid, boolean, text), public.ecount_begin_send(uuid, bigint, jsonb, integer, integer),
  public.ecount_hold(uuid, uuid, integer), public.ecount_finish_send(uuid, uuid, uuid, jsonb)
  from public, anon, authenticated;
grant execute on function
  public.ecount_save_connection(uuid, text, text, text, text, text, text), public.ecount_context(uuid, boolean, date[]),
  public.ecount_claim_call(uuid, text, integer), public.ecount_note_call(uuid, text, boolean, text, integer, integer, jsonb, uuid, uuid),
  public.ecount_note_test(uuid, boolean, text), public.ecount_begin_send(uuid, bigint, jsonb, integer, integer),
  public.ecount_hold(uuid, uuid, integer), public.ecount_finish_send(uuid, uuid, uuid, jsonb)
  to service_role;

-- ------------------------------------------------------------ RPC: 화면이 부르는 것
-- 연결 상태. 인증키는 돌려주지 않는다(대표에게도 끝 4자만).
create function public.ecount_settings() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare v_org uuid := app_private.require_org();
begin
  return app_private.ecount_settings_json(v_org, app_private.is_owner());
end $$;

-- 연결 지우기(대표만). 저장된 인증키·SESSION_ID 도 함께 지워진다(on delete cascade). 전송 기록은 남는다(유통사를 지울 때 지워진다).
create function public.ecount_disconnect() returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_org uuid := app_private.require_owner();
begin
  delete from public.ecount_connections where org_id = v_org;
  perform app_private.ecount_sweep(v_org);     -- 보내는 중이던 것이 있었다면 '알 수 없음'으로 남긴다
  return app_private.ecount_settings_json(v_org, true);
end $$;

-- 오류가 이어져 멈춘 것을 사람이 확인하고 다시 켠다.
create function public.ecount_resume() returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_org uuid := app_private.require_org();
begin
  update public.ecount_connections
     set errors = 0, halted_at = null, halt_reason = null, updated_at = now(), updated_by = (select auth.uid())
   where org_id = v_org;
  return app_private.ecount_settings_json(v_org, app_private.is_owner());
end $$;

-- '보냈는지 알 수 없음'을 사람이 이카운트 화면에서 확인한 뒤 적는다.
--   p_exists = true  : 전표가 있다 → 보낸 것으로 둔다(전표번호를 적을 수 있다)
--   p_exists = false : 전표가 없다 → 없던 일로 한다(void). 다음에 보낼 때 그 줄이 다시 나간다
create function public.ecount_resolve_unknown(p_id bigint, p_exists boolean, p_slip_no text default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_org uuid := app_private.require_org();
begin
  if p_exists is null then raise exception 'invalid_input' using errcode = '22023'; end if;
  update public.ecount_slips
     set status = case when p_exists then 'sent' else 'void' end,
         slip_no = case when p_exists then nullif(app_private.clean_name(p_slip_no, 60), '') else null end,
         resolved_by = (select auth.uid()), resolved_by_name = app_private.my_name(), resolved_at = now()
   where id = p_id and org_id = v_org and status = 'unknown';
  if not found then raise exception 'slip_not_found' using errcode = 'P0001'; end if;
  update public.ecount_connections set seq = seq + 1 where org_id = v_org;
  return jsonb_build_object('ok', true);
end $$;

-- 전송 이력: 전송(이카운트 저장 호출 한 번)마다 한 줄, 최근 것부터. 그 안의 전표별 결과도 같이 준다.
create function public.ecount_history(p_limit integer default 30) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_org uuid := app_private.require_org(); v_limit integer := least(greatest(coalesce(p_limit, 30), 1), 200);
begin
  perform app_private.ecount_sweep(v_org);
  return coalesce((
    select jsonb_agg(b.j order by b.at desc, b.first_id desc) from (
      select min(s.created_at) as at, min(s.id) as first_id, jsonb_build_object(
          'batch_id', s.batch_id, 'at', min(s.created_at), 'env', min(s.env), 'by', min(s.sent_by_name),
          'sent', count(*) filter (where s.status = 'sent'), 'failed', count(*) filter (where s.status = 'failed'),
          'unknown', count(*) filter (where s.status = 'unknown'), 'sending', count(*) filter (where s.status = 'sending'),
          'void', count(*) filter (where s.status = 'void'),
          'lines', coalesce(sum(s.line_count) filter (where s.status = 'sent'), 0),
          'slips', jsonb_agg(jsonb_build_object(
              'id', s.id, 'date', s.io_date, 'client', s.client_name, 'client_code', s.client_code, 'kind', s.kind, 'lines', s.line_count,
              'status', s.status, 'slip_no', s.slip_no, 'error', s.error, 'detail', s.detail,
              'resolved_by', s.resolved_by_name, 'resolved_at', s.resolved_at) order by s.id)) as j
        from public.ecount_slips s
       where s.org_id = v_org
       group by s.batch_id
       order by min(s.created_at) desc, min(s.id) desc
       limit v_limit) b), '[]'::jsonb);
end $$;

-- ------------------------------------------------------------ 실행 권한
revoke all on all functions in schema app_private from public;
grant execute on all functions in schema app_private to authenticated, service_role;

revoke all on function public.ecount_settings(), public.ecount_disconnect(), public.ecount_resume(),
  public.ecount_resolve_unknown(bigint, boolean, text), public.ecount_history(integer)
  from public, anon;
grant execute on function public.ecount_settings(), public.ecount_disconnect(), public.ecount_resume(),
  public.ecount_resolve_unknown(bigint, boolean, text), public.ecount_history(integer)
  to authenticated;
