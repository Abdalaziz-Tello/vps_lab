// PHP 8.3 as Ubuntu 24.04 ships it: php / php8.3 (php8.3-cli) and php-fpm8.3 (php8.3-fpm). Version and module answers
// only: running PHP code is not simulated.
import type { CommandFn } from '../types';
import { FsError } from '../types';
import { register } from '../shell/registry';

export const PHP_VERSION = '8.3.6';
const BUILT = 'Jan 27 2025 18:43:37';
const banner = (sapi: string): string =>
  `PHP ${PHP_VERSION} (${sapi}) (built: ${BUILT}) (NTS)\nCopyright (c) The PHP Group\nZend Engine v4.3.6, Copyright (c) Zend Technologies\n    with Zend OPcache v${PHP_VERSION}, Copyright (c), by Zend Technologies\n`;
const MODULES = ['calendar', 'Core', 'ctype', 'date', 'exif', 'FFI', 'fileinfo', 'filter', 'ftp', 'gettext', 'hash', 'iconv', 'json', 'libxml', 'openssl', 'pcntl', 'pcre', 'PDO', 'Phar', 'posix', 'random', 'readline', 'Reflection', 'session', 'shmop', 'sockets', 'sodium', 'SPL', 'standard', 'sysvmsg', 'sysvsem', 'sysvshm', 'tokenizer', 'Zend OPcache', 'zlib'];

const php: CommandFn = async (ctx) => {
  const a = ctx.argv[1];
  if (a === '-v' || a === '--version') { ctx.out(banner('cli')); return 0; }
  if (a === '-m' || a === '--modules') { ctx.out(`[PHP Modules]\n${MODULES.join('\n')}\n\n[Zend Modules]\nZend OPcache\n\n`); return 0; }
  if (a === '--ini') { ctx.out('Configuration File (php.ini) Path: /etc/php/8.3/cli\nLoaded Configuration File:         /etc/php/8.3/cli/php.ini\nScan for additional .ini files in: /etc/php/8.3/cli/conf.d\n'); return 0; }
  if (a === undefined) { ctx.note('the interactive php interpreter is not simulated in this lab'); return 0; }
  if (a.startsWith('-')) { ctx.note(`php ${a} is not simulated in this lab`); return 0; }
  try { ctx.m.fs.readFile(ctx.m.fs.resolve(ctx.cwd, a), ctx.cred); } catch (e) {
    if (e instanceof FsError) { ctx.out(`Could not open input file: ${a}\n`); return 1; }
    throw e;
  }
  ctx.note('running PHP code is not simulated in this lab');
  return 0;
};
register('php', php, { pkg: 'php8.3-cli', path: '/usr/bin/php' });
register('php8.3', php, { pkg: 'php8.3-cli', path: '/usr/bin/php8.3' });

register('php-fpm8.3', async (ctx) => {
  const a = ctx.argv[1];
  if (a === '-v' || a === '--version') { ctx.out(banner('fpm-fcgi')); return 0; }
  if (a === '-t' || a === '--test') {
    const d = new Date(ctx.m.now()).toUTCString().split(' '); // Sun, 30 Nov 2026 10:00:00 GMT
    ctx.err(`[${d[1]}-${d[2]}-${d[3]} ${d[4]}] NOTICE: configuration file /etc/php/8.3/fpm/php-fpm.conf test is successful\n\n`);
    return 0;
  }
  ctx.note('start php-fpm with systemctl start php8.3-fpm; running it by hand is not simulated in this lab');
  return 0;
}, { pkg: 'php8.3-fpm', path: '/usr/sbin/php-fpm8.3' });
