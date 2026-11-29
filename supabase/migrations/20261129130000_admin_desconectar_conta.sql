/*
  Desconectar uma conta de todos os aparelhos (usado quando o admin define uma senha nova).

  `admin_revoke_sessions(p_user)` apaga as sessões de login da conta. Os programas e o site
  abertos com essa conta saem na próxima renovação do acesso (no máximo cerca de 1 hora; o
  acesso já emitido vale até vencer) e pedem a senha nova.

  O programa que estava aberto não pode pegar de volta a vaga de "um computador por vez" nesse
  meio tempo: a sessão derrubada fica marcada (`replaced_session_id`) e `device_claim` responde
  `replaced` para ela mesmo quando nenhum outro computador está liberado. O programa então sai
  da conta na próxima conferência (a cada 2 minutos).

  Segurança: só a chave de serviço chama (a função admin-insights, depois de conferir que quem
  pediu é administrador). Clientes e visitantes não têm acesso.
*/

CREATE OR REPLACE FUNCTION admin_revoke_sessions(p_user uuid) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, auth
AS $$
DECLARE v_count integer;
BEGIN
  IF p_user IS NULL THEN RETURN 0; END IF;
  DELETE FROM auth.sessions WHERE user_id = p_user;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  -- o programa confere "um computador por vez" pela sessão: libera a vaga também
  UPDATE public.account_devices
     SET active = false, replaced_session_id = session_id, replaced_at = now()
   WHERE user_id = p_user AND active;
  RETURN v_count;
END $$;

REVOKE ALL ON FUNCTION admin_revoke_sessions(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION admin_revoke_sessions(uuid) TO service_role;

-- Igual à versão de 20261110190000_um_mac_por_vez, com uma mudança: a sessão derrubada (por outro
-- computador ou pelo admin) recebe 'replaced' mesmo sem nenhum computador liberado agora.
CREATE OR REPLACE FUNCTION device_claim(p_device text, p_name text DEFAULT NULL, p_take boolean DEFAULT false) RETURNS json
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_sid text := nullif(auth.jwt() ->> 'session_id', '');
  v_device text := left(btrim(coalesce(p_device, '')), 128);
  v_name text := nullif(left(btrim(coalesce(p_name, '')), 80), '');
  v_active account_devices;
  v_me account_devices;
BEGIN
  IF v_uid IS NULL THEN RETURN json_build_object('error', 'not_authenticated'); END IF;
  IF v_device = '' THEN RETURN json_build_object('error', 'invalid_device'); END IF;

  -- duas conferências da mesma conta ao mesmo tempo esperam uma pela outra
  PERFORM pg_advisory_xact_lock(hashtext('account_devices:' || v_uid::text));

  SELECT * INTO v_active FROM account_devices WHERE user_id = v_uid AND active;
  SELECT * INTO v_me FROM account_devices WHERE user_id = v_uid AND device_id = v_device;

  -- esta mesma sessão foi derrubada (outro computador entrou, ou o admin desconectou): sai da conta
  IF NOT coalesce(p_take, false) AND v_sid IS NOT NULL AND v_me.replaced_session_id = v_sid THEN
    RETURN json_build_object('status', 'replaced', 'other_name', v_active.device_name);
  END IF;

  IF v_active.device_id IS NOT NULL AND v_active.device_id <> v_device THEN
    IF NOT coalesce(p_take, false) THEN
      RETURN json_build_object('status', 'conflict', 'other_name', v_active.device_name, 'other_seen', v_active.last_seen);
    END IF;
    UPDATE account_devices
       SET active = false, replaced_session_id = session_id, replaced_at = now()
     WHERE user_id = v_uid AND device_id = v_active.device_id;
  END IF;

  INSERT INTO account_devices (user_id, device_id, device_name, active, session_id, last_seen)
  VALUES (v_uid, v_device, v_name, true, v_sid, now())
  ON CONFLICT (user_id, device_id) DO UPDATE
    SET device_name = coalesce(EXCLUDED.device_name, account_devices.device_name),
        active = true,
        session_id = EXCLUDED.session_id,
        replaced_session_id = NULL,
        replaced_at = NULL,
        last_seen = now();

  RETURN json_build_object('status', 'ok');
END $$;

REVOKE ALL ON FUNCTION device_claim(text, text, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION device_claim(text, text, boolean) TO authenticated;
