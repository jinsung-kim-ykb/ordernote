-- 오더노트 1단계 (2/3): 작업공간 저장
--
--  * workspaces: 오래 가는 데이터(품목 사전·거래처·거래처별 별칭·설정·확정한 날 기록). 유통사당 한 행.
--  * sessions:   오늘 작업(붙여넣은 주문·담당자 결정·확정 상태)과 '누가 편집 중인지'. 유통사당 한 행.
--  * 덮어쓰기 사고 금지: 저장할 때 내가 본 버전(p_expected)을 같이 보낸다. 그 사이 다른 사람이 저장했으면
--    저장하지 않고 최신본을 돌려준다(reason = 'conflict'). 말없이 남의 작업을 지우지 않는다.
--  * 오늘 작업은 한 번에 한 창만 편집한다. 편집 중 표시는 90초 동안 소식(heartbeat)이 없으면 풀린다.
--  * data 는 브라우저의 store.js 가 만든 JSON 이다. 읽는 쪽(브라우저·서버 함수)은 반드시 Store.migrate() 로 다시 검증한다.

create table public.workspaces (
  org_id uuid primary key references public.orgs (id) on delete cascade,
  data jsonb not null default '{}'::jsonb check (jsonb_typeof(data) = 'object'),
  version bigint not null default 0,
  updated_at timestamptz not null default now(),
  updated_by uuid
);

create table public.sessions (
  org_id uuid primary key references public.orgs (id) on delete cascade,
  data jsonb not null default '{}'::jsonb check (jsonb_typeof(data) = 'object'),
  version bigint not null default 0,
  updated_at timestamptz not null default now(),
  updated_by uuid,
  editor_id uuid,          -- 지금 편집 중인 사람
  editor_client text,      -- 그 사람의 창(브라우저 탭) 식별자
  editor_name text,
  editor_at timestamptz    -- 마지막 소식. 90초 넘게 없으면 편집 중이 아닌 것으로 본다
);

-- 유통사가 생기면 빈 작업공간과 오늘 작업을 같이 만든다.
create function app_private.init_org_storage() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  insert into public.workspaces (org_id) values (new.id);
  insert into public.sessions (org_id) values (new.id);
  return new;
end $$;
create trigger orgs_init_storage after insert on public.orgs
  for each row execute function app_private.init_org_storage();

alter table public.workspaces enable row level security;
alter table public.sessions enable row level security;
create policy workspaces_select_own on public.workspaces for select to authenticated
  using (org_id = (select app_private.current_org()));
create policy sessions_select_own on public.sessions for select to authenticated
  using (org_id = (select app_private.current_org()));

revoke all on public.workspaces, public.sessions from anon, authenticated;
grant select on public.workspaces, public.sessions to authenticated;
grant all on public.workspaces, public.sessions to service_role;

create function app_private.editor_ttl() returns interval
language sql immutable set search_path = '' as $$ select interval '90 seconds' $$;

create function app_private.editor_json(s public.sessions) returns jsonb
language sql stable set search_path = '' as $$
  select case when s.editor_id is not null and s.editor_at > now() - app_private.editor_ttl()
    then jsonb_build_object('user_id', s.editor_id, 'client', s.editor_client, 'name', s.editor_name, 'at', s.editor_at)
    else null end
$$;

create function app_private.my_name() returns text
language sql stable security definer set search_path = '' as $$
  select coalesce(nullif(display_name, ''), nullif(split_part(email, '@', 1), ''), '담당자')
    from public.members where user_id = (select auth.uid())
$$;

-- ------------------------------------------------------------ 불러오기
create function public.load_state(p_workspace boolean default true, p_session boolean default true) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare v_org uuid := app_private.require_org(); v jsonb := '{}'::jsonb; w public.workspaces; s public.sessions;
begin
  if p_workspace then
    select * into w from public.workspaces where org_id = v_org;
    v := v || jsonb_build_object('workspace', jsonb_build_object('version', w.version, 'data', w.data, 'updated_at', w.updated_at));
  end if;
  if p_session then
    select * into s from public.sessions where org_id = v_org;
    v := v || jsonb_build_object('session', jsonb_build_object('version', s.version, 'data', s.data, 'updated_at', s.updated_at,
                                                               'editor', app_private.editor_json(s)));
  end if;
  return v;
end $$;

-- ------------------------------------------------------------ 저장: 오래 가는 데이터
create function public.save_workspace(p_expected bigint, p_data jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_org uuid := app_private.require_org(); v_ver bigint; w public.workspaces;
begin
  if p_data is null or jsonb_typeof(p_data) <> 'object' then raise exception 'invalid_data' using errcode = '22023'; end if;
  if octet_length(p_data::text) > 6000000 then raise exception 'too_large' using errcode = '54000'; end if;
  update public.workspaces
     set data = p_data, version = version + 1, updated_at = now(), updated_by = (select auth.uid())
   where org_id = v_org and version = p_expected
   returning version into v_ver;
  if found then return jsonb_build_object('ok', true, 'version', v_ver); end if;
  select * into w from public.workspaces where org_id = v_org;
  return jsonb_build_object('ok', false, 'reason', 'conflict', 'version', w.version, 'data', w.data,
    'updated_by_name', (select coalesce(nullif(display_name, ''), '다른 담당자') from public.members where user_id = w.updated_by));
end $$;

-- ------------------------------------------------------------ 저장: 오늘 작업
create function public.save_session(p_expected bigint, p_data jsonb, p_client text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_org uuid := app_private.require_org();
  v_uid uuid := (select auth.uid());
  v_client text := left(coalesce(p_client, ''), 64);
  s public.sessions;
  v_editor jsonb;
  v_ver bigint;
begin
  if p_data is null or jsonb_typeof(p_data) <> 'object' then raise exception 'invalid_data' using errcode = '22023'; end if;
  if octet_length(p_data::text) > 3000000 then raise exception 'too_large' using errcode = '54000'; end if;
  select * into s from public.sessions where org_id = v_org for update;
  v_editor := app_private.editor_json(s);
  -- 다른 창이 편집 중이면 저장하지 않는다(넘겨받으려면 touch_state(…, p_force => true)).
  if v_editor is not null and not (s.editor_id = v_uid and s.editor_client = v_client) then
    return jsonb_build_object('ok', false, 'reason', 'not_editor', 'version', s.version, 'data', s.data, 'editor', v_editor);
  end if;
  if s.version <> p_expected then
    return jsonb_build_object('ok', false, 'reason', 'conflict', 'version', s.version, 'data', s.data, 'editor', v_editor);
  end if;
  update public.sessions
     set data = p_data, version = version + 1, updated_at = now(), updated_by = v_uid,
         editor_id = v_uid, editor_client = v_client, editor_name = app_private.my_name(), editor_at = now()
   where org_id = v_org
   returning version into v_ver;
  return jsonb_build_object('ok', true, 'version', v_ver);
end $$;

-- ------------------------------------------------------------ 상태 확인 · 편집 중 표시 · 넘겨받기
--  p_claim = false : 버전과 편집자만 확인한다. 내가 편집 중이면 소식(heartbeat)을 갱신한다.
--  p_claim = true  : 비어 있으면(또는 90초 넘게 소식이 없으면) 내가 편집자가 된다.
--  p_force = true  : 다른 사람이 편집 중이어도 넘겨받는다("내가 이어서 하기").
create function public.touch_state(p_client text, p_claim boolean default false, p_force boolean default false) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_uid uuid := app_private.require_user();
  v_org uuid := app_private.current_org();
  v_client text := left(coalesce(p_client, ''), 64);
  s public.sessions;
  v_active boolean;
  v_mine boolean;
begin
  if v_org is null then return jsonb_build_object('member', false); end if;
  select * into s from public.sessions where org_id = v_org for update;
  v_active := s.editor_id is not null and s.editor_at > now() - app_private.editor_ttl();
  v_mine := v_active and s.editor_id = v_uid and s.editor_client = v_client;
  if v_mine or (p_claim and (not v_active or p_force)) then
    update public.sessions
       set editor_id = v_uid, editor_client = v_client, editor_name = app_private.my_name(), editor_at = now()
     where org_id = v_org
     returning * into s;
    v_mine := true;
  end if;
  return jsonb_build_object(
    'member', true,
    'workspace_version', (select version from public.workspaces where org_id = v_org),
    'session_version', s.version,
    'editor', app_private.editor_json(s),
    'is_editor', v_mine);
end $$;

create function public.release_session(p_client text) returns void
language plpgsql security definer set search_path = '' as $$
declare v_org uuid := app_private.current_org();
begin
  if v_org is null then return; end if;
  update public.sessions set editor_id = null, editor_client = null, editor_name = null, editor_at = null
   where org_id = v_org and editor_id = (select auth.uid()) and editor_client = left(coalesce(p_client, ''), 64);
end $$;

revoke all on all functions in schema app_private from public;
grant execute on all functions in schema app_private to authenticated, service_role;

revoke all on function
  public.load_state(boolean, boolean), public.save_workspace(bigint, jsonb), public.save_session(bigint, jsonb, text),
  public.touch_state(text, boolean, boolean), public.release_session(text)
  from public, anon;
grant execute on function
  public.load_state(boolean, boolean), public.save_workspace(bigint, jsonb), public.save_session(bigint, jsonb, text),
  public.touch_state(text, boolean, boolean), public.release_session(text)
  to authenticated;
