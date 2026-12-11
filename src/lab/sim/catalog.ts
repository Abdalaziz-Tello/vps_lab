// The apt package catalog: what `apt install` can install on the simulated Ubuntu 24.04 (noble) server.
// Data only. The logic that installs and removes packages lives in packages.ts.
import nginxConf from '../seed/nginx/nginx.conf?raw';
import nginxDefaultSite from '../seed/nginx/sites-available-default?raw';
import nginxIndex from '../seed/nginx/index.nginx-debian.html?raw';
import nginxMime from '../seed/nginx/mime.types?raw';
import nginxFastcgi from '../seed/nginx/fastcgi.conf?raw';
import nginxFastcgiParams from '../seed/nginx/fastcgi_params?raw';
import nginxProxyParams from '../seed/nginx/proxy_params?raw';
import nginxScgi from '../seed/nginx/scgi_params?raw';
import nginxUwsgi from '../seed/nginx/uwsgi_params?raw';
import nginxFastcgiPhp from '../seed/nginx/snippets/fastcgi-php.conf?raw';
import nginxSnakeoil from '../seed/nginx/snippets/snakeoil.conf?raw';
import { DATA_PKGS } from './catalog-data';
import { mkdirOwned, touchLog } from './catalog-types';
import type { Pkg } from './catalog-types';

export type { Pkg, PkgFile } from './catalog-types';

const NGINX_UNIT = `# Stop dance for nginx
# =======================
#
# ExecStop sends SIGSTOP (graceful stop) to the nginx process.
# If, after 5s (--retry QUIT/5) nginx is still running, systemd takes control
# and sends SIGTERM (fast shutdown) to the main process.
# After another 5s (TimeoutStopSec=5), and if nginx is alive, systemd sends
# SIGKILL to all the remaining processes in the process group (KillMode=mixed).
#
# nginx signals reference doc:
# http://nginx.org/en/docs/control.html
#
[Unit]
Description=A high performance web server and a reverse proxy server
Documentation=man:nginx(8)
After=network-online.target remote-fs.target nss-lookup.target
Wants=network-online.target

[Service]
Type=forking
PIDFile=/run/nginx.pid
ExecStartPre=/usr/sbin/nginx -t -q -g 'daemon on; master_process on;'
ExecStart=/usr/sbin/nginx -g 'daemon on; master_process on;'
ExecReload=/usr/sbin/nginx -g 'daemon on; master_process on;' -s reload
ExecStop=-/sbin/start-stop-daemon --quiet --stop --retry QUIT/5 --pidfile /run/nginx.pid
TimeoutStopSec=5
KillMode=mixed

[Install]
WantedBy=multi-user.target
`;

const NGINX_LOGROTATE = `/var/log/nginx/*.log {
	daily
	missingok
	rotate 14
	compress
	delaycompress
	notifempty
	create 0640 www-data adm
	sharedscripts
	prerotate
		if [ -d /etc/logrotate.d/httpd-prerotate ]; then \\
			run-parts /etc/logrotate.d/httpd-prerotate; \\
		fi \\
	endscript
	postrotate
		invoke-rc.d nginx rotate >/dev/null 2>&1
	endscript
}
`;

const NGINX_VER = '1.24.0-2ubuntu7.1';

const NGINX_UFW = `[Nginx HTTP]
title=Web Server
description=Small, but very powerful and efficient web server
ports=80/tcp

[Nginx HTTPS]
title=Web Server (HTTPS)
description=Small, but very powerful and efficient web server
ports=443/tcp

[Nginx Full]
title=Web Server (HTTP,HTTPS)
description=Small, but very powerful and efficient web server
ports=80,443/tcp
`;

const NGINX_DEFAULT = `# Note: You may want to look at the following page before setting the ULIMIT.
# Related page: https://www.nginx.com/blog/tuning-nginx/

# Set the ulimit variable if you need defaults to change.
#   Example: ULIMIT="-n 4096"
#ULIMIT="-n 4096"
`;

const NGINX_INITD = `#!/bin/sh
### BEGIN INIT INFO
# Provides:          nginx
# Required-Start:    $local_fs $remote_fs $network $syslog $named
# Required-Stop:     $local_fs $remote_fs $network $syslog $named
# Default-Start:     2 3 4 5
# Default-Stop:      0 1 6
# Short-Description: starts the nginx web server
# Description:       starts nginx using start-stop-daemon
### END INIT INFO

PATH=/usr/local/sbin:/usr/local/bin:/sbin:/bin:/usr/sbin:/usr/bin
DAEMON=/usr/sbin/nginx
NAME=nginx
DESC=nginx

# Include nginx defaults if available
if [ -r /etc/default/nginx ]; then
	. /etc/default/nginx
fi

test -x $DAEMON || exit 0
`;

const NGINX_KOI_UTF = `# This map is not a full koi8-r <> utf8 map: it does not contain
# box-drawing and some other characters. Besides this map contains
# several koi8-u and Byelorussian letters which are not in koi8-r.
# If you need a full and standard map, use contrib/unicode2nginx/koi-utf
# map instead.

charset_map  koi8-r  utf-8 {

    80  E282AC ; # euro

    95  E280A2 ; # bullet

    9A  C2A0 ;   # &nbsp;

    9E  C2B7 ;   # &middot;

    A3  D191 ;   # small yo
}
`;
const NGINX_KOI_WIN = `charset_map  koi8-r  windows-1251 {

    80  88 ; # euro

    95  95 ; # bullet

    9A  A0 ; # &nbsp;

    9E  B7 ; # &middot;

    A3  B8 ; # small yo
}
`;
const NGINX_WIN_UTF = `# This map is not a full windows-1251 <> utf8 map: it does not
# contain Serbian and Macedonian letters.  If you need a full map,
# use contrib/unicode2nginx/win-utf map instead.

charset_map  windows-1251  utf-8 {

    82  E2809A ; # single low-9 quotation mark

    C0  D090 ;   # capital A
    E0  D0B0 ;   # small a
}
`;

export const CATALOG: Record<string, Pkg> = {
  'nginx-common': {
    version: NGINX_VER, size: '564 kB', dl: '43.4 kB', arch: 'all', pool: 'noble-updates/main', section: 'web',
    desc: 'small, powerful, scalable web/proxy server - common files',
    deps: [], bins: [],
    dirs: ['/etc/nginx/conf.d', '/etc/nginx/modules-enabled', '/etc/nginx/sites-available', '/etc/nginx/sites-enabled',
      '/etc/nginx/snippets', '/var/www/html', '/var/log/nginx', '/var/lib/nginx', '/etc/logrotate.d'],
    files: {
      '/etc/nginx/nginx.conf': { data: nginxConf },
      '/etc/nginx/mime.types': { data: nginxMime },
      '/etc/nginx/fastcgi.conf': { data: nginxFastcgi },
      '/etc/nginx/fastcgi_params': { data: nginxFastcgiParams },
      '/etc/nginx/proxy_params': { data: nginxProxyParams },
      '/etc/nginx/scgi_params': { data: nginxScgi },
      '/etc/nginx/uwsgi_params': { data: nginxUwsgi },
      '/etc/nginx/snippets/fastcgi-php.conf': { data: nginxFastcgiPhp },
      '/etc/nginx/snippets/snakeoil.conf': { data: nginxSnakeoil },
      '/etc/nginx/sites-available/default': { data: nginxDefaultSite },
      '/etc/nginx/sites-enabled/default': { data: '', link: '/etc/nginx/sites-available/default' },
      '/var/www/html/index.nginx-debian.html': { data: nginxIndex },
      '/etc/logrotate.d/nginx': { data: NGINX_LOGROTATE },
      '/etc/ufw/applications.d/nginx': { data: NGINX_UFW },
      '/etc/default/nginx': { data: NGINX_DEFAULT },
      '/etc/init.d/nginx': { data: NGINX_INITD, mode: 0o755 },
      '/etc/nginx/koi-utf': { data: NGINX_KOI_UTF },
      '/etc/nginx/koi-win': { data: NGINX_KOI_WIN },
      '/etc/nginx/win-utf': { data: NGINX_WIN_UTF },
    },
    postInstall(m) {
      mkdirOwned(m, '/var/log/nginx', 'www-data:adm', 0o750);
      touchLog(m, '/var/log/nginx/access.log', 'www-data:adm', 0o640);
      touchLog(m, '/var/log/nginx/error.log', 'www-data:adm', 0o640);
      mkdirOwned(m, '/var/lib/nginx', 'root:root', 0o755);
    },
  },
  nginx: {
    version: NGINX_VER, size: '1,032 kB', dl: '509 kB', pool: 'noble-updates/main', section: 'web',
    desc: 'small, powerful, scalable web/proxy server',
    deps: ['nginx-common'], bins: ['/usr/sbin/nginx'], services: ['nginx'],
    suggests: ['fcgiwrap', 'nginx-doc'],
    files: { '/usr/lib/systemd/system/nginx.service': { data: NGINX_UNIT } },
  },
  'nginx-core': {
    version: NGINX_VER, size: '27 kB', dl: '3,562 B', pool: 'noble-updates/main', section: 'metapackages',
    desc: 'nginx web/proxy server (standard version)', deps: ['nginx'], bins: [],
  },
  ...Object.fromEntries(['extras', 'full', 'light'].map((v): [string, Pkg] => [`nginx-${v}`, {
    version: NGINX_VER, size: '27 kB', dl: '3,562 B', pool: 'noble-updates/universe', section: 'metapackages',
    desc: `nginx web/proxy server (${v} version)`, deps: ['nginx'], bins: [],
  }])),
  ...DATA_PKGS,
};
