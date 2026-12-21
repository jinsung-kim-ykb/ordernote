-- 오더노트 2단계: 카카오톡 채널로 받은 주문
--
--  * kakao_channels: 유통사별 수신 설정(수신 토큰의 해시, 켜짐/꺼짐, 접수 답장 문구, 마지막 수신 시각). 유통사당 한 행.
--  * kakao_senders:  발신자(채널에 글을 보낸 식당). 카카오가 주는 식별값만 있고 이름·전화번호는 없다.
--                    담당자가 어느 거래처인지 한 번 지정하면(client_name) 다음 글부터 그 거래처로 들어온다.
--  * kakao_messages: 받은 글 원문. 화면으로 가져가면 taken_at 이 찍힌다. 보관 기간(90일)이 지나면 지운다.
--
-- 원칙 (1단계와 같다)
--  * 모든 테이블에 RLS 를 켠다. 브라우저(authenticated)는 자기 유통사 행을 읽기만 하고, 쓰기는 전부 아래 함수(RPC)로만 한다.
--  * 수신(kakao_receive)·정리(kakao_purge_old)는 서버 함수(service_role)만 부른다.
--  * 수신 토큰 원문은 저장하지 않는다. sha256 해시만 둔다(토큰은 만들 때 한 번만 대표에게 보여 준다).
--  * 유통사를 지우면 on delete cascade 로 전부 함께 지워진다.
--  * 이 단계에서 서버는 받아서 쌓아 두기만 한다. 해석은 담당자가 화면으로 가져간 뒤에 일어난다.

-- ------------------------------------------------------------ 테이블
create table public.kakao_channels (
  org_id uuid primary key references public.orgs (id) on delete cascade,
  token_hash text unique check (token_hash is null or token_hash ~ '^[0-9a-f]{64}$'),   -- sha256(수신 토큰) 16진수. null = 아직 주소를 만들지 않음
  token_tail text,                 -- 토큰 끝 4자(64자 중). 화면에서 "지금 쓰는 주소가 어느 것인지" 알아보는 용도
  token_created_at timestamptz,
  enabled boolean not null default false,
  reply_text text not null default '주문 접수했습니다. 확인 후 안내드리겠습니다.'
    check (char_length(reply_text) between 1 and 300),
  last_received_at timestamptz,
  rate_window timestamptz,         -- 분당 수신 제한: 지금 세고 있는 1분이 시작된 시각
  rate_count integer not null default 0,
  updated_at timestamptz not null default now(),
  updated_by uuid
);

create table public.kakao_senders (
  id bigint generated always as identity primary key,
  org_id uuid not null references public.orgs (id) on delete cascade,
  sender_key text not null check (char_length(sender_key) between 1 and 100),          -- userRequest.user.id (봇마다 다른 값, 최대 70자)
  plusfriend_key text check (plusfriend_key is null or char_length(plusfriend_key) <= 100),   -- properties.plusfriendUserKey (오면 같이 둔다)
  is_friend boolean,               -- 채널을 추가한 사용자인지(오면)
  client_name text check (client_name is null or char_length(client_name) between 1 and 60),  -- 지정된 거래처 이름. null = 아직 지정 안 함
  blocked boolean not null default false,
  first_seen_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  assigned_at timestamptz,
  assigned_by uuid,
  unique (org_id, sender_key)
);

create table public.kakao_messages (
  id bigint generated always as identity primary key,
  org_id uuid not null references public.orgs (id) on delete cascade,
  sender_id bigint not null references public.kakao_senders (id) on delete cascade,
  received_at timestamptz not null default now(),
  body text not null check (char_length(body) <= 4000),       -- 받은 글 원문. 길이는 서버 함수의 MAX_BODY_CHARS 와 같다
  kind text not null default 'text' check (kind in ('text', 'photo')),   -- photo = 사진·파일처럼 글이 아닌 것(해석하지 않는다)
  taken_at timestamptz,            -- 화면(오늘 작업)으로 가져간 시각. null = 아직 안 가져감
  taken_by uuid
);
create index kakao_messages_pending_idx on public.kakao_messages (org_id, received_at) where taken_at is null;
create index kakao_messages_org_time_idx on public.kakao_messages (org_id, received_at);
create index kakao_messages_sender_idx on public.kakao_messages (sender_id, received_at desc);

-- ------------------------------------------------------------ RLS
alter table public.kakao_channels enable row level security;
alter table public.kakao_senders enable row level security;
alter table public.kakao_messages enable row level security;

-- 읽기만 허용한다. insert/update/delete 정책이 없으므로 직접 쓰기는 전부 거부된다.
create policy kakao_channels_select_own on public.kakao_channels for select to authenticated
  using (org_id = (select app_private.current_org()));
create policy kakao_senders_select_own on public.kakao_senders for select to authenticated
  using (org_id = (select app_private.current_org()));
create policy kakao_messages_select_own on public.kakao_messages for select to authenticated
  using (org_id = (select app_private.current_org()));

revoke all on public.kakao_channels, public.kakao_senders, public.kakao_messages from anon, authenticated;
-- 수신 설정은 토큰 해시와 제한 계수기를 뺀 열만 읽을 수 있다.
grant select (org_id, token_tail, token_created_at, enabled, reply_text, last_received_at, updated_at)
  on public.kakao_channels to authenticated;
grant select on public.kakao_senders, public.kakao_messages to authenticated;
grant all on public.kakao_channels, public.kakao_senders, public.kakao_messages to service_role;

-- ------------------------------------------------------------ 도우미
create function app_private.kakao_retention() returns interval
language sql immutable set search_path = '' as $$ select interval '90 days' $$;

create function app_private.kakao_default_reply() returns text
language sql immutable set search_path = '' as $$ select '주문 접수했습니다. 확인 후 안내드리겠습니다.'::text $$;

-- 같은 요청이 다시 온 것으로 보는 간격. 카카오 요청에는 메시지 고유 번호가 없어서 "같은 발신자 · 같은 글 · 이 간격 안"으로 판단한다.
create function app_private.kakao_dedupe_window() returns interval
language sql immutable set search_path = '' as $$ select interval '60 seconds' $$;

-- 답장 문구 다듬기: 제어 문자(줄바꿈 제외)를 빼고 앞뒤 공백을 자른다.
create function app_private.clean_reply(p text) returns text
language sql immutable set search_path = '' as $$
  select btrim(regexp_replace(replace(coalesce(p, ''), E'\r', ''), '[\x01-\x09\x0b-\x1f\x7f]', '', 'g'))
$$;

-- 주의: security definer 가 아니다. 아래 RPC(유통사를 auth.uid() 로 정한 뒤) 안에서만 쓰이고,
-- 브라우저 역할이 직접 부르면 RLS 와 열 권한(토큰 해시는 못 읽음)에 막힌다 — 인자로 남의 유통사를 볼 수 없다.
create function app_private.kakao_settings_json(p_org uuid) returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_build_object(
    'enabled', coalesce(c.enabled, false),
    'reply_text', coalesce(c.reply_text, app_private.kakao_default_reply()),
    'default_reply', app_private.kakao_default_reply(),
    'has_token', c.token_hash is not null,
    'token_tail', c.token_tail,
    'token_created_at', c.token_created_at,
    'last_received_at', c.last_received_at,
    'retention_days', extract(day from app_private.kakao_retention())::int)
  from (select 1) one left join public.kakao_channels c on c.org_id = p_org
$$;

-- ------------------------------------------------------------ 수신 (서버 함수 kakao-in 전용)
-- 한 번의 호출로 "토큰 확인 → 분당 제한 → 발신자 기록 → 중복 확인 → 저장"을 끝낸다. AI 도 외부 호출도 없다.
--
--  돌려주는 값
--    { ok: true,  reply: <접수 답장 문구>, duplicate: false | true }
--    { ok: false, reason: 'unknown_token' | 'disabled' | 'rate_limited' | 'blocked' | 'invalid_input' }   ← 저장하지 않음
--
--  중복 판단의 한계: 카카오 요청에는 메시지 고유 번호가 없다. 그래서 "같은 발신자가 같은 글을 60초 안에 또 보낸 것"을
--  같은 요청이 다시 온 것으로 보고 한 번만 저장한다.
--    - 60초가 지난 뒤에 같은 요청이 다시 오면 두 번 저장된다.
--    - 식당이 정말로 같은 글을 60초 안에 두 번 보내면 한 번만 저장된다(붙여넣기 파서도 같은 발신자·같은 분·같은 글은 한 번만 센다).
--  같은 유통사의 수신은 kakao_channels 행 잠금으로 줄 세워서, 동시에 두 번 와도 둘 다 저장되지 않는다.
create function public.kakao_receive(
  p_token_hash text, p_sender_key text, p_text text, p_kind text default 'text',
  p_plusfriend_key text default null, p_is_friend boolean default null, p_rate_per_min integer default 60
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  c public.kakao_channels;
  s public.kakao_senders;
  v_text text := coalesce(p_text, '');
  v_kind text := coalesce(p_kind, 'text');
  v_limit integer := greatest(coalesce(p_rate_per_min, 60), 1);
  v_count integer;
begin
  if p_token_hash is null or p_token_hash !~ '^[0-9a-f]{64}$'
     or p_sender_key is null or char_length(p_sender_key) not between 1 and 100
     or v_kind not in ('text', 'photo') or char_length(v_text) > 4000
     or (v_kind = 'text' and btrim(v_text) = '') then
    return jsonb_build_object('ok', false, 'reason', 'invalid_input');
  end if;

  select * into c from public.kakao_channels where token_hash = p_token_hash for update;
  if not found then return jsonb_build_object('ok', false, 'reason', 'unknown_token'); end if;
  if not c.enabled then return jsonb_build_object('ok', false, 'reason', 'disabled'); end if;

  -- 토큰 하나당 분당 수신 건수 제한(1분 단위로 센다)
  if c.rate_window is null or c.rate_window <= now() - interval '1 minute' then
    update public.kakao_channels set rate_window = now(), rate_count = 1 where org_id = c.org_id;
    v_count := 1;
  else
    update public.kakao_channels set rate_count = rate_count + 1 where org_id = c.org_id returning rate_count into v_count;
  end if;
  if v_count > v_limit then return jsonb_build_object('ok', false, 'reason', 'rate_limited'); end if;

  insert into public.kakao_senders (org_id, sender_key, plusfriend_key, is_friend)
    values (c.org_id, p_sender_key, nullif(left(coalesce(p_plusfriend_key, ''), 100), ''), p_is_friend)
  on conflict (org_id, sender_key) do update
    set last_seen_at = now(),
        plusfriend_key = coalesce(excluded.plusfriend_key, public.kakao_senders.plusfriend_key),
        is_friend = coalesce(excluded.is_friend, public.kakao_senders.is_friend)
  returning * into s;
  if s.blocked then return jsonb_build_object('ok', false, 'reason', 'blocked'); end if;

  if exists (select 1 from public.kakao_messages
              where sender_id = s.id and body = v_text and kind = v_kind
                and received_at > now() - app_private.kakao_dedupe_window()) then
    return jsonb_build_object('ok', true, 'duplicate', true, 'reply', c.reply_text);
  end if;

  insert into public.kakao_messages (org_id, sender_id, body, kind) values (c.org_id, s.id, v_text, v_kind);
  update public.kakao_channels set last_received_at = now() where org_id = c.org_id;
  -- 보관 기간이 지난 원문은 그 유통사에 새 글이 들어올 때 같이 지운다(오래 수신이 없는 유통사는 kakao_purge_old 가 지운다)
  delete from public.kakao_messages where org_id = c.org_id and received_at < now() - app_private.kakao_retention();
  return jsonb_build_object('ok', true, 'duplicate', false, 'reply', c.reply_text);
end $$;

-- 보관 기간(90일)이 지난 원문을 모든 유통사에서 지운다. 서버 전용(예약 작업이나 대시보드 SQL 편집기에서 실행).
create function public.kakao_purge_old() returns integer
language plpgsql security definer set search_path = '' as $$
declare v_n integer;
begin
  delete from public.kakao_messages where received_at < now() - app_private.kakao_retention();
  get diagnostics v_n = row_count;
  return v_n;
end $$;

revoke all on function public.kakao_receive(text, text, text, text, text, boolean, integer), public.kakao_purge_old()
  from public, anon, authenticated;
grant execute on function public.kakao_receive(text, text, text, text, text, boolean, integer), public.kakao_purge_old()
  to service_role;

-- ------------------------------------------------------------ RPC: 수신 설정 (보기는 누구나, 바꾸기는 대표만)
create function public.kakao_settings() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare v_org uuid := app_private.require_org();
begin
  return app_private.kakao_settings_json(v_org) || jsonb_build_object('is_owner', app_private.is_owner());
end $$;

-- 수신 토큰을 새로 만든다(처음 만들 때도, 다시 만들 때도). 토큰 원문은 여기서 한 번만 돌려주고 DB 에는 해시만 남긴다.
-- 다시 만들면 예전 주소는 바로 못 쓰게 된다. 처음 만들 때는 수신을 켠다(다시 만들 때는 켜짐/꺼짐을 그대로 둔다).
create function public.kakao_rotate_token() returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_org uuid := app_private.require_owner();
  -- 무작위 uuid 두 개를 이어 붙인 64자(무작위 244비트). 추측할 수 없는 길이다.
  v_token text := replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', '');
  v_hash text := encode(sha256(convert_to(v_token, 'UTF8')), 'hex');
begin
  insert into public.kakao_channels (org_id, token_hash, token_tail, token_created_at, enabled, updated_by)
    values (v_org, v_hash, right(v_token, 4), now(), true, (select auth.uid()))
  on conflict (org_id) do update
    set token_hash = excluded.token_hash, token_tail = excluded.token_tail, token_created_at = now(),
        enabled = case when public.kakao_channels.token_hash is null then true else public.kakao_channels.enabled end,
        updated_at = now(), updated_by = excluded.updated_by;
  return app_private.kakao_settings_json(v_org) || jsonb_build_object('is_owner', true, 'token', v_token);
end $$;

-- 수신 켜기/끄기와 접수 답장 문구. null 로 준 값은 바꾸지 않는다.
create function public.kakao_update_settings(p_enabled boolean default null, p_reply text default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_org uuid := app_private.require_owner(); v_reply text;
begin
  if p_reply is not null then
    v_reply := app_private.clean_reply(p_reply);
    if char_length(v_reply) not between 1 and 300 then raise exception 'invalid_reply' using errcode = '22023'; end if;
  end if;
  insert into public.kakao_channels (org_id, updated_by) values (v_org, (select auth.uid())) on conflict (org_id) do nothing;
  if p_enabled and (select token_hash from public.kakao_channels where org_id = v_org) is null then
    raise exception 'no_token' using errcode = 'P0001';
  end if;
  update public.kakao_channels
     set enabled = coalesce(p_enabled, enabled), reply_text = coalesce(v_reply, reply_text),
         updated_at = now(), updated_by = (select auth.uid())
   where org_id = v_org;
  return app_private.kakao_settings_json(v_org) || jsonb_build_object('is_owner', true);
end $$;

-- ------------------------------------------------------------ RPC: 받은 주문 보기 · 가져가기
-- 아직 가져가지 않은 받은 글의 건수(차단한 발신자의 글은 세지 않는다). 화면이 주기적으로 부른다.
create function public.kakao_pending_count() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare v_org uuid := app_private.require_org();
begin
  return (
    select jsonb_build_object(
      'count', count(*),
      'unknown_senders', count(distinct m.sender_id) filter (where s.client_name is null),
      'enabled', coalesce((select enabled from public.kakao_channels where org_id = v_org), false))
      from public.kakao_messages m join public.kakao_senders s on s.id = m.sender_id
     where m.org_id = v_org and m.taken_at is null and not s.blocked);
end $$;

-- 아직 가져가지 않은 받은 글(오래된 것부터)과 그 발신자들. at = 받은 시각(한국 시간, 카톡 내보내기와 같은 분 단위).
create function public.kakao_pending(p_limit integer default 200) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare v_org uuid := app_private.require_org(); v_limit integer := least(greatest(coalesce(p_limit, 200), 1), 500); v jsonb;
begin
  with msgs as (
    select m.id, m.sender_id, m.received_at, m.body, m.kind
      from public.kakao_messages m join public.kakao_senders s on s.id = m.sender_id
     where m.org_id = v_org and m.taken_at is null and not s.blocked
     order by m.received_at, m.id
     limit v_limit)
  select jsonb_build_object(
      'messages', coalesce((select jsonb_agg(jsonb_build_object(
          'id', id, 'sender_id', sender_id, 'received_at', received_at,
          'at', to_char(received_at at time zone 'Asia/Seoul', 'YYYY-MM-DD HH24:MI'),
          'body', body, 'kind', kind) order by received_at, id) from msgs), '[]'::jsonb),
      'senders', coalesce((select jsonb_agg(jsonb_build_object(
          'id', s.id, 'client_name', s.client_name, 'first_seen_at', s.first_seen_at, 'is_friend', s.is_friend,
          'key_tail', right(s.sender_key, 4)) order by s.first_seen_at, s.id)
        from public.kakao_senders s where s.id in (select sender_id from msgs)), '[]'::jsonb))
    into v;
  return v || public.kakao_pending_count();
end $$;

-- 받은 글을 오늘 작업으로 가져갔다고 표시한다. 오늘 작업을 편집 중인 창만 할 수 있다(읽기 전용으로 연 사람은 못 한다).
-- 화면은 "오늘 작업에 넣고 서버 저장이 끝난 뒤"에 이 함수를 부른다 — 순서가 반대면 저장 실패 때 주문이 사라진다.
create function public.kakao_take(p_client text, p_ids bigint[]) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_org uuid := app_private.require_org();
  v_uid uuid := (select auth.uid());
  s public.sessions;
  v_editing boolean;
  v_n integer;
begin
  if coalesce(array_length(p_ids, 1), 0) > 1000 then raise exception 'too_many' using errcode = '54000'; end if;
  select * into s from public.sessions where org_id = v_org;
  v_editing := coalesce(s.editor_id = v_uid and s.editor_client = left(coalesce(p_client, ''), 64)
                        and s.editor_at > now() - app_private.editor_ttl(), false);
  if not v_editing then raise exception 'not_editor' using errcode = 'P0001'; end if;
  update public.kakao_messages set taken_at = now(), taken_by = v_uid
   where org_id = v_org and id = any (coalesce(p_ids, '{}'::bigint[])) and taken_at is null;
  get diagnostics v_n = row_count;
  return jsonb_build_object('taken', v_n) || public.kakao_pending_count();
end $$;

-- ------------------------------------------------------------ RPC: 발신자
-- 발신자가 어느 거래처인지 지정한다(한 번 지정하면 다음 글부터 그 거래처로 들어온다). 빈 값이면 지정을 푼다.
create function public.kakao_assign_sender(p_sender bigint, p_client text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_org uuid := app_private.require_org(); v_name text := app_private.clean_name(p_client, 60); v_row public.kakao_senders;
begin
  update public.kakao_senders
     set client_name = nullif(v_name, ''),
         assigned_at = case when v_name = '' then null else now() end,
         assigned_by = case when v_name = '' then null else (select auth.uid()) end
   where id = p_sender and org_id = v_org
   returning * into v_row;
  if not found then raise exception 'sender_not_found' using errcode = 'P0001'; end if;
  return jsonb_build_object('id', v_row.id, 'client_name', v_row.client_name, 'blocked', v_row.blocked);
end $$;

-- 주문이 아닌 발신자(광고·잘못 보낸 사람)를 차단한다. 차단하면 그 발신자의 글은 더 저장하지 않고, 이미 받은 글도 목록에서 빠진다.
create function public.kakao_block_sender(p_sender bigint, p_blocked boolean default true) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_org uuid := app_private.require_org(); v_row public.kakao_senders;
begin
  update public.kakao_senders set blocked = coalesce(p_blocked, true)
   where id = p_sender and org_id = v_org
   returning * into v_row;
  if not found then raise exception 'sender_not_found' using errcode = 'P0001'; end if;
  return jsonb_build_object('id', v_row.id, 'client_name', v_row.client_name, 'blocked', v_row.blocked);
end $$;

-- 발신자와 그 발신자에게서 받은 글을 전부 지운다(삭제 요청을 받았을 때). 대표만.
create function public.kakao_forget_sender(p_sender bigint) returns void
language plpgsql security definer set search_path = '' as $$
declare v_org uuid := app_private.require_owner();
begin
  delete from public.kakao_senders where id = p_sender and org_id = v_org;
  if not found then raise exception 'sender_not_found' using errcode = 'P0001'; end if;
end $$;

-- 발신자 목록(최근에 글을 보낸 순). 지정을 바꾸거나 차단을 풀 때 쓴다.
create function public.kakao_senders() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare v_org uuid := app_private.require_org();
begin
  return coalesce((
    select jsonb_agg(row_json order by last_seen_at desc, id desc) from (
      select s.id, s.last_seen_at, jsonb_build_object(
          'id', s.id, 'client_name', s.client_name, 'blocked', s.blocked, 'is_friend', s.is_friend,
          'key_tail', right(s.sender_key, 4), 'first_seen_at', s.first_seen_at, 'last_seen_at', s.last_seen_at,
          'messages', (select count(*) from public.kakao_messages m where m.sender_id = s.id),
          'pending', (select count(*) from public.kakao_messages m where m.sender_id = s.id and m.taken_at is null)) as row_json
        from public.kakao_senders s where s.org_id = v_org
       order by s.last_seen_at desc, s.id desc limit 500) x), '[]'::jsonb);
end $$;

-- ------------------------------------------------------------ 실행 권한
revoke all on all functions in schema app_private from public;
grant execute on all functions in schema app_private to authenticated, service_role;

revoke all on function
  public.kakao_settings(), public.kakao_rotate_token(), public.kakao_update_settings(boolean, text),
  public.kakao_pending_count(), public.kakao_pending(integer), public.kakao_take(text, bigint[]),
  public.kakao_assign_sender(bigint, text), public.kakao_block_sender(bigint, boolean),
  public.kakao_forget_sender(bigint), public.kakao_senders()
  from public, anon;
grant execute on function
  public.kakao_settings(), public.kakao_rotate_token(), public.kakao_update_settings(boolean, text),
  public.kakao_pending_count(), public.kakao_pending(integer), public.kakao_take(text, bigint[]),
  public.kakao_assign_sender(bigint, text), public.kakao_block_sender(bigint, boolean),
  public.kakao_forget_sender(bigint), public.kakao_senders()
  to authenticated;
