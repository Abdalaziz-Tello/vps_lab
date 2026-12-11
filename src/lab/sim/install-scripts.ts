// Lab handlers for the install scripts curl downloads (their text carries `# lab:<name>`, see
// registerLabScript): NodeSource setup_N.x and get.docker.com.
import type { Ctx } from '../types';
import { registerLabScript } from '../shell/registry';
import { applyGetDocker, applyNodesource } from './packages';

const tstamp = (ctx: Ctx) => new Date(ctx.m.now()).toISOString().slice(0, 19).replace('T', ' ');
const COLORS = { info: '\x1b[38;5;79m', success: '\x1b[1;32m', error: '\x1b[1;31m' };

/** NodeSource setup_N.x: root configures the repo; others fail at `apt-get update` like the real script. */
registerLabScript('nodesource', async (ctx, args) => {
  const major = +(args[0] ?? 22) || 22;
  if (ctx.cred.uid !== 0) {
    ctx.out(`${COLORS.info}${tstamp(ctx)} - Installing pre-requisites\x1b[0m\n`);
    await ctx.sh.run('apt-get update -y');
    // `if ! apt-get update -y; then handle_error "$?" …`: $? is the negated status, 0
    ctx.out(`${COLORS.error}${tstamp(ctx)} - Error: Failed to run 'apt-get update' (Exit Code: 0)\x1b[0m\n`);
    return 0;
  }
  const text = applyNodesource(ctx.m, major);
  for (const line of text.split('\n')) {
    if (!line) continue;
    if (!/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d - /.test(line)) { ctx.out(line + '\n'); continue; }
    const c = /successfully|N\|solid Runtime, run/.test(line) ? COLORS.success : COLORS.info;
    ctx.out(`${c}${line}\x1b[0m\n`);
  }
  ctx.out('\n');
  return 0;
});

const DOCKER_HEADER = '# Executing docker install script, commit: 4c94a56999e10efcf48c5b8e3f6b1d6d6cd5d3fa\n';
/** The steps get.docker.com runs on Ubuntu 24.04 (printed as-is by --dry-run, where sh_c="echo"). */
const DOCKER_STEPS = [
  'apt-get -qq update >/dev/null',
  'DEBIAN_FRONTEND=noninteractive apt-get -y -qq install ca-certificates curl >/dev/null',
  'install -m 0755 -d /etc/apt/keyrings',
  'curl -fsSL "https://download.docker.com/linux/ubuntu/gpg" -o /etc/apt/keyrings/docker.asc',
  'chmod a+r /etc/apt/keyrings/docker.asc',
  'echo "deb [arch=amd64 signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu noble stable" > /etc/apt/sources.list.d/docker.list',
  'apt-get -qq update >/dev/null',
  'DEBIAN_FRONTEND=noninteractive apt-get -y -qq install docker-ce docker-ce-cli containerd.io docker-compose-plugin docker-ce-rootless-extras docker-buildx-plugin >/dev/null',
];

/**
 * get.docker.com: `--dry-run` only prints the steps. Root runs each step with `sh -c`; anyone else gets
 * `sudo -E sh -c`, so sudo asks for the password at the first step and a refusal stops the script (`set -e`).
 */
registerLabScript('get-docker', async (ctx) => {
  const args = ctx.argv.slice(1);
  if (args.includes('--dry-run')) {
    ctx.out(DOCKER_HEADER + DOCKER_STEPS.map((s) => `${s}\n`).join(''));
    return 0;
  }
  if (ctx.cred.uid === 0) { ctx.out(applyGetDocker(ctx.m)); return 0; }
  ctx.out(DOCKER_HEADER);
  ctx.err(`+ sudo -E sh -c ${DOCKER_STEPS[0]}\n`);
  const st = await ctx.sh.run('sudo -E sh -c true');
  if (st !== 0) return 1;
  ctx.out(applyGetDocker(ctx.m).split('\n').slice(2).join('\n').replace(/^\+ sh -c /gm, '+ sudo -E sh -c '));
  return 0;
});
