/*
# Erros do programa no painel de administração

Quando a criação do VS com IA falha no computador de um cliente, o programa manda a mensagem e os dados do
computador (sistema, processador, memória, disco livre, modo escolhido). O admin vê a lista na aba "Erros do
programa" e sabe o que aconteceu sem precisar pedir print.

- `app_errors`: um registro por erro. RLS ligado e sem políticas: tudo passa pelas funções.
- `report_app_error(kind, message, detail)`: chamada pelo programa (conta logada). No máximo 30 por conta por hora.
- `admin_app_errors(days)`: lista do admin, com o e-mail da conta.
*/

CREATE TABLE IF NOT EXISTS app_errors (
  id bigserial PRIMARY KEY,
  user_id uuid REFERENCES auth.users(id) ON DELETE CASCADE,
  kind text NOT NULL,
  message text NOT NULL,
  detail jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS app_errors_created_idx ON app_errors (created_at DESC);
CREATE INDEX IF NOT EXISTS app_errors_user_idx ON app_errors (user_id, created_at DESC);
ALTER TABLE app_errors ENABLE ROW LEVEL SECURITY;

CREATE OR REPLACE FUNCTION report_app_error(p_kind text, p_message text, p_detail jsonb DEFAULT '{}'::jsonb) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
BEGIN
  IF auth.uid() IS NULL OR p_kind !~ '^[a-z0-9_]{2,40}$' OR coalesce(p_message, '') = '' THEN RETURN; END IF;
  IF (SELECT count(*) FROM app_errors WHERE user_id = auth.uid() AND created_at > now() - interval '1 hour') >= 30 THEN
    RETURN;
  END IF;
  INSERT INTO app_errors (user_id, kind, message, detail)
  VALUES (
    auth.uid(),
    p_kind,
    left(p_message, 4000),
    CASE WHEN jsonb_typeof(p_detail) = 'object' AND length(p_detail::text) <= 8000 THEN p_detail ELSE '{}'::jsonb END
  );
END $$;

CREATE OR REPLACE FUNCTION admin_app_errors(p_days int DEFAULT 30) RETURNS json
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public
AS $$
DECLARE r json;
BEGIN
  PERFORM _require_admin();
  SELECT coalesce(json_agg(x ORDER BY x.created_at DESC), '[]'::json) INTO r FROM (
    SELECT e.id, e.created_at, e.kind, e.message, e.detail, u.email
      FROM app_errors e
      LEFT JOIN auth.users u ON u.id = e.user_id
     WHERE e.created_at > now() - make_interval(days => least(greatest(coalesce(p_days, 30), 1), 365))
     ORDER BY e.created_at DESC
     LIMIT 500
  ) x;
  RETURN r;
END $$;

REVOKE EXECUTE ON FUNCTION report_app_error(text, text, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION report_app_error(text, text, jsonb) TO authenticated;
REVOKE EXECUTE ON FUNCTION admin_app_errors(int) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION admin_app_errors(int) TO authenticated;
