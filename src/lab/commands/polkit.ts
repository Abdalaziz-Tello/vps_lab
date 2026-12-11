// polkit authentication for non-root systemctl, as pkttyagent prints it on the terminal.
import type { Ctx } from '../types';
import { checkPassword, groupsOf, listUsers } from '../core/users';

export type Action = 'manage-units' | 'manage-unit-files' | 'reload-daemon';
const POLKIT_MSG: Record<string, string> = {
  'manage-unit-files': 'Authentication is required to manage system service or unit files.',
  'reload-daemon': 'Authentication is required to reload the systemd state.',
};

/** Authenticate a non-root caller like pkttyagent does. Returns true when the action may go ahead. */
export async function polkit(ctx: Ctx, action: Action, verb: string, unitName: string, denied: string, state: { authed: boolean }): Promise<boolean> {
  if (ctx.cred.uid === 0 || state.authed) return true;
  const fs = ctx.m.fs;
  const admins = listUsers(fs).filter((p) => p.name !== 'root' && groupsOf(fs, p.name).includes('sudo')).sort((x, y) => x.uid - y.uid);
  const me = admins.find((p) => p.name === ctx.user);
  if (!me) {
    ctx.err(`${denied}: Access denied\nSee system logs and 'systemctl status ${unitName}' for details.\n`);
    return false;
  }
  const label = (p: { gecos: string; name: string }) => `${p.gecos.length ? p.gecos : p.name} (${p.name})`;
  ctx.err(`==== AUTHENTICATING FOR org.freedesktop.systemd1.${action} ====\n`);
  ctx.err(`${POLKIT_MSG[action] ?? `Authentication is required to ${verb} '${unitName}'.`}\n`);
  let who = me;
  if (admins.length > 1) {
    ctx.err('Multiple identities can be used for authentication:\n');
    admins.forEach((p, i) => ctx.err(` ${i + 1}.  ${label(p)}\n`));
    const pick = await ctx.tty.readLine(`Choose identity to authenticate as (1-${admins.length}): `);
    if (pick === null) { ctx.err('==== AUTHENTICATION CANCELED ====\n'); ctx.err(`${denied}: Access denied\n`); return false; }
    const n = pick.trim() === '' ? 1 : Number(pick.trim());
    const chosen = admins[n - 1];
    if (!chosen) { ctx.err('==== AUTHENTICATION CANCELED ====\n'); ctx.err(`${denied}: Access denied\n`); return false; }
    who = chosen;
  } else ctx.err(`Authenticating as: ${label(who)}\n`);
  const pw = await ctx.tty.readLine('Password: ', { secret: true });
  if (pw === null) { ctx.err('==== AUTHENTICATION CANCELED ====\n'); ctx.err(`${denied}: Access denied\n`); return false; }
  ctx.secret(pw);
  if (!(await checkPassword(fs, who.name, pw))) {
    ctx.err('polkit-agent-helper-1: pam_authenticate failed: Authentication failure\n==== AUTHENTICATION FAILED ====\n');
    ctx.err(`${denied}: Access denied\n`);
    return false;
  }
  ctx.err('==== AUTHENTICATION COMPLETE ====\n');
  state.authed = true;
  return true;
}
