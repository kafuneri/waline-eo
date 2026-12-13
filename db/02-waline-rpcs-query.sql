-- Part 2/3: Query Helpers, Select & Count (run after 01, before 03)

CREATE OR REPLACE FUNCTION public._waline_col_type(p_table text, p_col text) RETURNS text LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE v_col text := lower(COALESCE(p_col, ''));
BEGIN
  IF p_table = 'wl_comment' THEN
    IF v_col IN ('id','user_id','pid','rid','like') THEN RETURN 'int'; END IF;
    IF v_col = 'sticky' THEN RETURN 'numeric'; END IF;
    IF v_col IN ('insertedat','createdat','updatedat') THEN RETURN 'timestamp'; END IF;
    IF v_col IN ('comment','ip','link','mail','nick','status','ua','url') THEN RETURN 'text'; END IF;
  ELSIF p_table = 'wl_counter' THEN
    IF v_col IN ('id','time','reaction0','reaction1','reaction2','reaction3','reaction4','reaction5','reaction6','reaction7','reaction8') THEN RETURN 'int'; END IF;
    IF v_col IN ('createdat','updatedat') THEN RETURN 'timestamp'; END IF;
    IF v_col = 'url' THEN RETURN 'text'; END IF;
  ELSIF p_table = 'wl_users' THEN
    IF v_col = 'id' THEN RETURN 'int'; END IF;
    IF v_col IN ('createdat','updatedat') THEN RETURN 'timestamp'; END IF;
    IF v_col IN ('display_name','email','password','type','label','url','avatar','github','twitter','facebook','google','weibo','qq','oidc','huawei','2fa') THEN RETURN 'text'; END IF;
  ELSE RAISE EXCEPTION 'invalid_table: %', p_table;
  END IF;
  RAISE EXCEPTION 'invalid_column: %.%', p_table, p_col;
END;
$$;

CREATE OR REPLACE FUNCTION public._waline_lit(p_type text, p_val jsonb) RETURNS text LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE v_txt text;
BEGIN
  IF p_val IS NULL OR jsonb_typeof(p_val) = 'null' THEN RETURN 'NULL'; END IF;
  v_txt := p_val #>> '{}';
  IF p_type = 'int' THEN
    IF v_txt ~ '^-?[0-9]{1,10}$' AND v_txt::bigint BETWEEN -2147483648 AND 2147483647 THEN RETURN format('%s::int', quote_literal(v_txt)); END IF;
    RETURN NULL;
  ELSIF p_type = 'numeric' THEN
    IF v_txt ~ '^-?[0-9]+(\.[0-9]+)?$' THEN RETURN format('%s::numeric', quote_literal(v_txt)); END IF;
    RETURN NULL;
  ELSIF p_type = 'timestamp' THEN
    RETURN format('%s::timestamp', quote_literal(v_txt));
  END IF;
  RETURN quote_literal(v_txt);
END;
$$;

CREATE OR REPLACE FUNCTION public._waline_build_where(p_table text, p_where jsonb) RETURNS text LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE logic text; parts text[] := ARRAY[]::text[]; rec record; col text; tp text; idn text; op text; arg jsonb; lit text; el jsonb; arr text[];
BEGIN
  IF p_where IS NULL OR jsonb_typeof(p_where) <> 'object' THEN RETURN 'TRUE'; END IF;
  logic := CASE WHEN lower(COALESCE(p_where->>'_logic', 'and')) = 'or' THEN ' OR ' ELSE ' AND ' END;
  FOR rec IN SELECT key, value FROM jsonb_each(p_where) LOOP
    IF rec.key = '_logic' THEN CONTINUE; END IF;
    IF rec.key = '_complex' THEN parts := array_append(parts, format('(%s)', public._waline_build_where(p_table, rec.value))); CONTINUE; END IF;
    col := CASE WHEN lower(rec.key) = 'objectid' THEN 'id' ELSE lower(rec.key) END;
    tp := public._waline_col_type(p_table, col); idn := format('%I', col);
    IF rec.value IS NULL OR jsonb_typeof(rec.value) = 'null' THEN parts := array_append(parts, format('%s IS NULL', idn)); CONTINUE; END IF;
    IF jsonb_typeof(rec.value) = 'array' THEN
      op := upper(COALESCE(rec.value->>0, '')); arg := rec.value->1;
      IF op IN ('IN', 'NOT IN') THEN
        arr := ARRAY[]::text[];
        IF jsonb_typeof(arg) = 'array' THEN
          FOR el IN SELECT value FROM jsonb_array_elements(arg) LOOP
            lit := public._waline_lit(tp, el);
            IF lit IS NOT NULL AND lit <> 'NULL' THEN arr := array_append(arr, lit); END IF;
          END LOOP;
        END IF;
        IF COALESCE(array_length(arr, 1), 0) = 0 THEN parts := array_append(parts, CASE WHEN op = 'IN' THEN 'FALSE' ELSE 'TRUE' END);
        ELSIF op = 'IN' THEN parts := array_append(parts, format('%s IN (%s)', idn, array_to_string(arr, ',')));
        ELSE parts := array_append(parts, format('(%s IS NULL OR %s NOT IN (%s))', idn, idn, array_to_string(arr, ','))); END IF;
      ELSIF op IN ('LIKE', 'ILIKE') THEN
        parts := array_append(parts, format('%s::text %s %s', idn, op, quote_literal(COALESCE(arg #>> '{}', ''))));
      ELSIF op IN ('!=', '<>') THEN
        lit := public._waline_lit(tp, arg);
        parts := array_append(parts, CASE WHEN lit = 'NULL' THEN format('%s IS NOT NULL', idn) WHEN lit IS NULL THEN 'TRUE' ELSE format('(%s IS NULL OR %s <> %s)', idn, idn, lit) END);
      ELSIF op IN ('>', '>=', '<', '<=', '=') THEN
        lit := public._waline_lit(tp, arg);
        parts := array_append(parts, CASE WHEN lit IS NULL OR lit = 'NULL' THEN 'FALSE' ELSE format('%s %s %s', idn, op, lit) END);
      ELSE RAISE EXCEPTION 'unsupported_op: %', op;
      END IF;
      CONTINUE;
    END IF;
    lit := public._waline_lit(tp, rec.value);
    parts := array_append(parts, CASE WHEN lit IS NULL OR lit = 'NULL' THEN 'FALSE' ELSE format('%s = %s', idn, lit) END);
  END LOOP;
  IF COALESCE(array_length(parts, 1), 0) = 0 THEN RETURN 'TRUE'; END IF;
  RETURN array_to_string(parts, logic);
END;
$$;

CREATE OR REPLACE FUNCTION public.waline_select(p_table text, p_where jsonb DEFAULT '{}'::jsonb, p_order jsonb DEFAULT '[]'::jsonb, p_fields jsonb DEFAULT NULL, p_limit int DEFAULT NULL, p_offset int DEFAULT NULL) RETURNS jsonb LANGUAGE plpgsql STABLE AS $$
DECLARE w text; cols text := '*'; clist text[] := ARRAY['id']; olist text[] := ARRAY[]::text[]; el jsonb; f text; dir text; nls text; expr text; q text; res jsonb;
BEGIN
  IF p_table NOT IN ('wl_comment','wl_counter','wl_users') THEN RAISE EXCEPTION 'invalid_table: %', p_table; END IF;
  w := public._waline_build_where(p_table, p_where);
  IF p_fields IS NOT NULL AND jsonb_typeof(p_fields) = 'array' AND jsonb_array_length(p_fields) > 0 THEN
    FOR el IN SELECT value FROM jsonb_array_elements(p_fields) LOOP
      f := CASE WHEN lower(el #>> '{}') = 'objectid' THEN 'id' ELSE lower(el #>> '{}') END;
      PERFORM public._waline_col_type(p_table, f);
      IF NOT (f = ANY(clist)) THEN clist := array_append(clist, f); END IF;
    END LOOP;
    SELECT string_agg(format('%I', x), ', ') INTO cols FROM unnest(clist) AS x;
  END IF;
  IF p_order IS NOT NULL AND jsonb_typeof(p_order) = 'array' THEN
    FOR el IN SELECT value FROM jsonb_array_elements(p_order) LOOP
      f := lower(COALESCE(el->>'field', '')); IF f = 'objectid' THEN f := 'id'; END IF;
      dir := upper(COALESCE(NULLIF(el->>'direction', ''), 'ASC')); IF dir NOT IN ('ASC','DESC') THEN RAISE EXCEPTION 'invalid_dir: %', dir; END IF;
      nls := upper(COALESCE(el->>'nulls', '')); IF nls NOT IN ('','FIRST','LAST') THEN RAISE EXCEPTION 'invalid_nulls: %', nls; END IF;
      IF f = 'popularity' AND p_table = 'wl_comment' THEN
        expr := '(COALESCE(wl_comment."like",0)+(SELECT COALESCE(SUM(1+COALESCE(__r."like",0)),0) FROM public.wl_comment AS __r WHERE __r.rid=wl_comment.id AND __r.url=wl_comment.url AND COALESCE(__r.status,'''') NOT IN (''waiting'',''spam'')))';
      ELSE PERFORM public._waline_col_type(p_table, f); expr := format('%I', f);
      END IF;
      olist := array_append(olist, expr || ' ' || dir || CASE WHEN nls <> '' THEN ' NULLS ' || nls ELSE '' END);
    END LOOP;
  END IF;
  q := format('SELECT %s FROM public.%I WHERE %s', cols, p_table, w);
  IF COALESCE(array_length(olist, 1), 0) > 0 THEN q := q || ' ORDER BY ' || array_to_string(olist, ', '); END IF;
  IF p_limit IS NOT NULL AND p_limit >= 0 THEN q := q || format(' LIMIT %s', p_limit); END IF;
  IF p_offset IS NOT NULL AND p_offset > 0 THEN q := q || format(' OFFSET %s', p_offset); END IF;
  EXECUTE format('SELECT COALESCE(jsonb_agg(row_to_json(t)::jsonb), ''[]''::jsonb) FROM (%s) t', q) INTO res;
  RETURN res;
END;
$$;

CREATE OR REPLACE FUNCTION public.waline_count(p_table text, p_where jsonb DEFAULT '{}'::jsonb, p_group jsonb DEFAULT NULL) RETURNS jsonb LANGUAGE plpgsql STABLE AS $$
DECLARE v_where text; v_cnt int; v_el jsonb; v_f text; v_grp text[] := ARRAY[]::text[]; v_cols text; v_res jsonb;
BEGIN
  IF p_table NOT IN ('wl_comment','wl_counter','wl_users') THEN RAISE EXCEPTION 'invalid_table: %', p_table; END IF;
  v_where := public._waline_build_where(p_table, p_where);
  IF p_group IS NULL OR jsonb_typeof(p_group) <> 'array' OR jsonb_array_length(p_group) = 0 THEN
    EXECUTE format('SELECT COUNT(*)::int FROM public.%I WHERE %s', p_table, v_where) INTO v_cnt;
    RETURN to_jsonb(COALESCE(v_cnt, 0));
  END IF;
  FOR v_el IN SELECT value FROM jsonb_array_elements(p_group) LOOP
    v_f := CASE WHEN lower(v_el #>> '{}') = 'objectid' THEN 'id' ELSE lower(v_el #>> '{}') END;
    PERFORM public._waline_col_type(p_table, v_f);
    v_grp := array_append(v_grp, format('%I', v_f));
  END LOOP;
  v_cols := array_to_string(v_grp, ', ');
  EXECUTE format('SELECT COALESCE(jsonb_agg(row_to_json(t)::jsonb), ''[]''::jsonb) FROM (SELECT %s, COUNT(*)::int AS count FROM public.%I WHERE %s GROUP BY %s) t', v_cols, p_table, v_where, v_cols) INTO v_res;
  RETURN v_res;
END;
$$;

REVOKE ALL ON FUNCTION public._waline_col_type(text,text), public._waline_lit(text,jsonb), public._waline_build_where(text,jsonb), public.waline_select(text,jsonb,jsonb,jsonb,int,int), public.waline_count(text,jsonb,jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._waline_col_type(text,text), public._waline_lit(text,jsonb), public._waline_build_where(text,jsonb), public.waline_select(text,jsonb,jsonb,jsonb,int,int), public.waline_count(text,jsonb,jsonb) TO service_role;
