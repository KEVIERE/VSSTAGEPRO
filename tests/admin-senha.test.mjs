// Admin define uma senha nova para o cliente (ninguém vê a senha atual).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const src = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const fn = src('supabase/functions/admin-insights/index.ts');
const block = fn.slice(fn.indexOf('if (action === "set-password")'), fn.indexOf('// Ação "online"'));

test('só administrador, depois da conferência de admin', () => {
  assert.ok(fn.indexOf('if (!adminCheck.ok) return json({ error: "not_allowed" }, 403);') < fn.indexOf('if (action === "set-password")'));
});

test('recusa senha curta, a própria conta e outro administrador', () => {
  assert.match(block, /password !== password\.trim\(\) \|\| password\.length < 8 \|\| bytes > 72/);
  assert.match(block, /adminCheck\.userId === targetUserId/);
  assert.match(block, /from\("app_admins"\)/);
  assert.match(block, /if \(adminErr\) return json/, 'na dúvida, recusa');
});

test('a senha nunca vai para o histórico nem para a resposta', () => {
  const audit = block.slice(block.indexOf('admin_audit'));
  assert.doesNotMatch(audit, /\bpassword\b(?!")/);
  assert.match(block, /return json\(\{ ok: true, signedOut \}\)/);
});

test('desconectar: função só da chave de serviço', () => {
  const m = src('supabase/migrations/20261129130000_admin_desconectar_conta.sql');
  assert.match(m, /DELETE FROM auth\.sessions WHERE user_id = p_user/);
  assert.match(m, /REVOKE ALL ON FUNCTION admin_revoke_sessions\(uuid\) FROM PUBLIC, anon, authenticated/);
  assert.match(m, /GRANT EXECUTE ON FUNCTION admin_revoke_sessions\(uuid\) TO service_role/);
});

test('ficha da conta tem a seção Senha', () => {
  const ui = src('src/components/admin/UsersTab.tsx');
  assert.match(ui, /title="Senha"/);
  assert.match(ui, /adminApi\.setUserPassword\(user\.id, pw, pwSignOut\)/);
  assert.match(ui, /crypto\.getRandomValues/);
  assert.doesNotMatch(ui, /console\.(log|info)\([^)]*newPw/);
});

test('desconectar marca a sessão derrubada e o programa não pega a vaga de volta', () => {
  const m = src('supabase/migrations/20261129130000_admin_desconectar_conta.sql');
  assert.match(m, /SET active = false, replaced_session_id = session_id, replaced_at = now\(\)\n\s+WHERE user_id = p_user AND active/);
  const claim = m.slice(m.indexOf('CREATE OR REPLACE FUNCTION device_claim'));
  assert.ok(claim.indexOf("v_me.replaced_session_id = v_sid") < claim.indexOf('IF v_active.device_id IS NOT NULL'), "'replaced' antes do teste de outro computador");
});

test('interface: copia a senha salva, trava o campo ao salvar e remonta ao trocar de conta', () => {
  const ui = src('src/components/admin/UsersTab.tsx');
  assert.match(ui, /<UserDrawer\n\s+key=\{selected\.id\}/);
  assert.match(ui, /navigator\.clipboard\.writeText\(savedPw\)/);
  assert.match(ui, /disabled=\{busy === 'pw'\}/);
  assert.match(ui, /const PW_CHARS = 'abcdefghjkmnpqrstuvwxyz23456789';/);
});
