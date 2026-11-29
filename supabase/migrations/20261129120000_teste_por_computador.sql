/*
  Um teste grátis por computador.

  Por quê (29/11/2026): com o download sem cadastro, a conta é criada dentro do programa. Sem
  esta regra, bastava criar uma conta nova a cada 48 horas no mesmo computador para usar o
  VS Stage de graça para sempre.

  Como:
  - `trial_devices`: o primeiro teste grátis de cada computador (código do computador, o mesmo
    de `account_devices`, gerado pelo programa a partir do número da placa).
  - `license_status(p_device)`: o programa novo manda o código do computador. Se o computador já
    teve o teste de outra conta, a resposta é `expired` com `reason = 'device_trial_used'`
    (o programa mostra "este computador já usou o teste grátis" e oferece a assinatura).
    Quem pagou, tem bônus ou é parceiro não passa por aqui: só o teste grátis é por computador.
  - Programa antigo (sem o código) continua funcionando como antes até se atualizar.
  - O que já aconteceu conta: cada computador que já teve conta em teste fica com a conta que
    começou o teste primeiro.

  Segurança: RLS ligado e sem políticas; só as funções SECURITY DEFINER leem e escrevem.
*/

CREATE TABLE IF NOT EXISTS trial_devices (
  device_id text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  first_trial_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS trial_devices_user ON trial_devices (user_id);
ALTER TABLE trial_devices ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON trial_devices FROM PUBLIC, anon, authenticated;

-- Computadores que já tiveram conta em teste: fica a conta que começou o teste primeiro.
INSERT INTO trial_devices (device_id, user_id, first_trial_at)
SELECT DISTINCT ON (d.device_id) d.device_id, d.user_id, l.trial_started_at
  FROM account_devices d
  JOIN director_licenses l ON l.user_id = d.user_id
 WHERE l.trial_started_at IS NOT NULL
 ORDER BY d.device_id, l.trial_started_at, d.created_at
ON CONFLICT (device_id) DO NOTHING;

-- Resposta para "este computador já usou o teste grátis de outra conta".
CREATE OR REPLACE FUNCTION _device_trial_used() RETURNS json
LANGUAGE sql IMMUTABLE AS $$
  SELECT json_build_object('status', 'expired', 'reason', 'device_trial_used',
                           'paid_before', false, 'had_paid', false)
$$;
REVOKE EXECUTE ON FUNCTION _device_trial_used() FROM PUBLIC, anon, authenticated;

DROP FUNCTION IF EXISTS license_status();

CREATE OR REPLACE FUNCTION license_status(p_device text DEFAULT NULL) RETURNS json
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_device text := nullif(left(btrim(coalesce(p_device, '')), 128), '');
  v_row director_licenses;
  v_td trial_devices;
  v_end timestamptz;
  v_hours int;
  v_paid_before boolean;
BEGIN
  IF v_uid IS NULL THEN RETURN json_build_object('status', 'anonymous'); END IF;
  v_row := _ensure_license(v_uid);

  IF v_row.blocked THEN
    RETURN json_build_object('status', 'blocked', 'reason', v_row.blocked_reason);
  END IF;

  -- Período pago (PIX ou cartão pela InfinitePay, ou tempo manual): sem renovação automática.
  IF v_row.pix_paid_until IS NOT NULL AND v_row.pix_paid_until > now()
     AND NOT (v_row.subscription = 'active' AND v_row.current_period_end IS NOT NULL
              AND v_row.current_period_end > v_row.pix_paid_until) THEN
    RETURN json_build_object(
      'status', 'active', 'subscription', 'pix',
      'plan', v_row.plan, 'current_period_end', v_row.pix_paid_until
    );
  END IF;

  IF v_row.subscription = 'active' THEN
    RETURN json_build_object(
      'status', 'active', 'subscription', 'active',
      'plan', v_row.plan, 'current_period_end', v_row.current_period_end
    );
  END IF;

  IF v_row.comp_until IS NOT NULL AND v_row.comp_until > now() THEN
    RETURN json_build_object('status', 'active', 'subscription', 'promo', 'plan', 'promo', 'current_period_end', v_row.comp_until);
  END IF;

  -- Teste ainda não começou: o site só informa; o programa liga o relógio agora.
  -- ('pending' não abre o programa: o programa só libera 'trial' e 'active'.)
  IF v_row.trial_started_at IS NULL THEN
    IF _request_from_site() THEN
      RETURN json_build_object(
        'status', 'pending',
        'hours_left', v_row.trial_hours,
        'days_left', ceil(v_row.trial_hours / 24.0)::int
      );
    END IF;
    -- este computador já teve o teste de outra conta: o relógio nem começa
    IF v_device IS NOT NULL AND EXISTS (
      SELECT 1 FROM trial_devices WHERE device_id = v_device AND user_id <> v_uid
    ) THEN
      RETURN _device_trial_used();
    END IF;
    UPDATE director_licenses SET trial_started_at = now()
     WHERE user_id = v_uid AND trial_started_at IS NULL
    RETURNING * INTO v_row;
    IF NOT FOUND THEN
      SELECT * INTO v_row FROM director_licenses WHERE user_id = v_uid;
    END IF;
  END IF;

  v_end := v_row.trial_started_at + make_interval(hours => v_row.trial_hours);
  v_hours := greatest(0, ceil(extract(epoch from (v_end - now())) / 3600)::int);

  IF now() < v_end THEN
    -- Um teste por computador: o primeiro teste fica registrado neste computador. Outra conta
    -- que começou o teste depois, neste mesmo computador, não usa o teste aqui.
    IF v_device IS NOT NULL THEN
      INSERT INTO trial_devices (device_id, user_id, first_trial_at)
      VALUES (v_device, v_uid, v_row.trial_started_at)
      ON CONFLICT (device_id) DO NOTHING;
      SELECT * INTO v_td FROM trial_devices WHERE device_id = v_device;
      IF v_td.user_id <> v_uid AND v_row.trial_started_at >= v_td.first_trial_at THEN
        RETURN _device_trial_used();
      END IF;
    END IF;
    RETURN json_build_object(
      'status', 'trial',
      'trial_started_at', v_row.trial_started_at,
      'ends_at', v_end,
      'hours_left', v_hours,
      'days_left', ceil(v_hours / 24.0)::int
    );
  END IF;

  -- Vencido: diz se foi o período pago ou o teste grátis que terminou.
  v_paid_before := v_row.pix_paid_until IS NOT NULL OR _affiliate_has_paid(v_uid);
  RETURN json_build_object(
    'status', 'expired',
    'trial_started_at', v_row.trial_started_at,
    'ends_at', v_end,
    'reason', CASE WHEN v_paid_before THEN 'paid_period_over' ELSE 'trial_over' END,
    'paid_before', v_paid_before,
    'had_paid', v_paid_before,
    'paid_until', CASE WHEN v_paid_before THEN coalesce(v_row.pix_paid_until, v_row.current_period_end) END,
    'last_plan', CASE WHEN v_paid_before AND v_row.plan IN ('monthly', 'yearly') THEN v_row.plan END
  );
END $$;
REVOKE EXECUTE ON FUNCTION license_status(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION license_status(text) TO authenticated;
