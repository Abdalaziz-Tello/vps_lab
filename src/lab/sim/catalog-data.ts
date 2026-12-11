// Catalog entries other than nginx: databases, runtimes, tools and the libraries they pull in.
import type { Machine } from '../core/machine';
import { chownByName, mkdirOwned, touchLog } from './catalog-types';
import type { Pkg } from './catalog-types';

const ROOT = { uid: 0, gid: 0, groups: [0] };

/** A package with the common fields filled in. */
function pk(version: string, size: string, dl: string, desc: string, extra: Partial<Pkg> = {}): Pkg {
  return { version, size, dl, desc, deps: [], bins: [], ...extra };
}
const upd = 'noble-updates/main';
const uni = 'noble/universe';
const uniUpd = 'noble-updates/universe';

/** Small dependency libraries, listed as name → [version, installed size, download size, pool]. */
const LIBS: Record<string, [string, string, string, string?]> = {
  'git-man': ['1:2.43.0-1ubuntu7.1', '1,982 kB', '1,100 kB', upd],
  'liberror-perl': ['0.17029-2', '53.7 kB', '23.8 kB'],
  libcares2: ['1.27.0-1.0ubuntu1', '151 kB', '73.7 kB', uni],
  libnode109: ['18.19.1+dfsg-6ubuntu5', '39.0 MB', '11.6 MB', uni],
  'nodejs-doc': ['18.19.1+dfsg-6ubuntu5', '5,166 kB', '1,146 kB', uni],
  'node-acorn': ['8.8.1+ds+~cs25.17.7-2', '584 kB', '115 kB', uni],
  'node-cjs-module-lexer': ['1.2.2+dfsg-5', '129 kB', '33.4 kB', uni],
  'node-undici': ['5.26.3+dfsg1+~cs23.11.12-1', '1,176 kB', '216 kB', uni],
  'node-xtend': ['4.0.2-3', '15.9 kB', '3,522 B', uni],
  'node-gyp': ['9.3.0-2', '291 kB', '81.7 kB', uni],
  'node-abbrev': ['2.0.0-1', '15.3 kB', '5,014 B', uni],
  'node-agent-base': ['6.0.2+~cs5.4.2-2', '30.6 kB', '10.1 kB', uni],
  'node-archy': ['1.0.0-5', '16.3 kB', '4,986 B', uni],
  'node-chownr': ['2.0.0-1', '14.9 kB', '4,632 B', uni],
  'node-cli-table': ['0.3.11+~cs0.13.3-1', '116 kB', '41.1 kB', uni],
  'node-colors': ['1.4.0+~1.4.0-1', '83.0 kB', '24.2 kB', uni],
  'node-debug': ['4.3.4+~cs4.1.7-1', '49.2 kB', '17.3 kB', uni],
  'node-glob': ['8.1.0+~cs7.6.15-1', '210 kB', '57.3 kB', uni],
  'node-graceful-fs': ['4.2.10-1', '53.6 kB', '14.4 kB', uni],
  'node-inherits': ['2.0.4-6', '14.0 kB', '4,264 B', uni],
  'node-ini': ['3.0.1-1', '30.9 kB', '8,654 B', uni],
  'node-lodash': ['4.17.21+dfsg+~cs8.31.198-3', '1,254 kB', '309 kB', uni],
  'node-mkdirp': ['1.0.4+~1.0.2-3', '31.2 kB', '9,498 B', uni],
  'node-ms': ['2.1.3+~cs0.7.31-3', '20.7 kB', '6,244 B', uni],
  'node-nopt': ['5.0.0-2', '45.9 kB', '14.2 kB', uni],
  'node-once': ['1.4.0-7', '14.5 kB', '4,136 B', uni],
  'node-read': ['1.0.7-3', '14.6 kB', '4,554 B', uni],
  'node-rimraf': ['3.0.2-2', '29.0 kB', '9,396 B', uni],
  'node-semver': ['7.5.4+~7.5.0-1', '99.4 kB', '28.5 kB', uni],
  'node-ssri': ['9.0.1-2', '54.2 kB', '17.6 kB', uni],
  'node-tar': ['6.1.14+~cs7.0.2-2', '249 kB', '66.6 kB', uni],
  'node-which': ['2.0.2+~cs1.3.2-3', '27.1 kB', '8,342 B', uni],
  'node-wrappy': ['1.0.2-3', '10.7 kB', '3,174 B', uni],
  'node-yallist': ['4.0.0+~4.0.1-1', '36.3 kB', '9,586 B', uni],
  'postgresql-client-common': ['257build1', '36.0 kB', '36.0 kB'],
  'postgresql-common': ['257build1', '808 kB', '161 kB'],
  libpq5: ['16.4-0ubuntu0.24.04.2', '556 kB', '145 kB', upd],
  'ssl-cert': ['1.1.2ubuntu1', '4,490 B', '4,490 B'],
  libllvm17t64: ['1:17.0.6-9ubuntu1', '104 MB', '26.0 MB'],
  'mysql-common': ['5.8+1.1.0build1', '7,574 B', '7,574 B'],
  libaio1t64: ['0.3.113-6build1', '18.5 kB', '7,590 B'],
  'libcgi-fast-perl': ['1:2.17-1', '19.9 kB', '10.3 kB'],
  'libcgi-pm-perl': ['4.63-1', '428 kB', '185 kB'],
  libedit2: ['3.1-20230828-1build1', '257 kB', '97.6 kB'],
  'libevent-core-2.1-7t64': ['2.1.12-stable-9ubuntu2', '381 kB', '91.2 kB'],
  'libevent-pthreads-2.1-7t64': ['2.1.12-stable-9ubuntu2', '53.6 kB', '7,970 B'],
  'libfcgi-bin': ['2.4.2-2ubuntu4', '72.3 kB', '11.3 kB', uni],
  'libfcgi-perl': ['0.82+ds-3build1', '69.6 kB', '21.8 kB', uni],
  'libfcgi0t64': ['2.4.2-2ubuntu4', '85.8 kB', '27.3 kB', uni],
  'libhtml-template-perl': ['2.97-2', '123 kB', '58.0 kB'],
  libmecab2: ['0.996-14ubuntu4', '1,149 kB', '211 kB'],
  'libprotobuf-lite32t64': ['3.21.12-8.2build1', '2,689 kB', '238 kB'],
  'mecab-ipadic': ['2.7.0-20070801+main-3', '64.2 MB', '6,718 kB'],
  'mecab-ipadic-utf8': ['2.7.0-20070801+main-3', '12.3 kB', '4,386 B'],
  'mecab-utils': ['0.996-14ubuntu4', '35.4 kB', '4,982 B'],
  'mysql-client-core-8.0': ['8.0.40-0ubuntu0.24.04.1', '6,732 kB', '2,712 kB', upd],
  'mysql-client-8.0': ['8.0.40-0ubuntu0.24.04.1', '22.3 kB', '22.7 kB', upd],
  'mysql-server-core-8.0': ['8.0.40-0ubuntu0.24.04.1', '81.8 MB', '17.7 MB', upd],
  'redis-tools': ['5:7.0.15-1build2', '3,181 kB', '1,085 kB', uni],
  libjemalloc2: ['5.3.0-2build1', '796 kB', '240 kB', uni],
  liblzf1: ['3.6-4', '12.7 kB', '6,712 B', uni],
  'bridge-utils': ['1.7.1-1ubuntu2', '117 kB', '33.9 kB'],
  containerd: ['1.7.12-0ubuntu4.1', '82.3 MB', '37.9 MB', uniUpd],
  runc: ['1.1.12-0ubuntu3.1', '17.3 MB', '8,000 kB', uniUpd],
  'dns-root-data': ['2024071801~ubuntu0.24.04.1', '5,908 B', '5,962 B', upd],
  'dnsmasq-base': ['2.90-2build2', '802 kB', '376 kB'],
  pigz: ['2.8-1', '172 kB', '65.6 kB', uni],
  'ubuntu-fan': ['0.12.16+24.04.1', '35.2 kB', '34.2 kB', upd],
  'docker-buildx': ['0.14.1-0ubuntu1~24.04.1', '53.2 MB', '17.2 MB', uni],
  'docker-compose': ['1.29.2-6ubuntu1', '1,274 kB', '255 kB', uni],
  'docker-compose-v2': ['2.24.6+ds1-0ubuntu1~24.04.1', '65.0 MB', '19.5 MB', uni],
  'python3-setuptools': ['68.1.2-2ubuntu1.1', '1,764 kB', '397 kB', upd],
  'python3-wheel': ['0.42.0-2', '130 kB', '47.6 kB'],
  'python3-dev': ['3.12.3-0ubuntu2', '26.7 kB', '26.7 kB', upd],
  'libpython3-dev': ['3.12.3-0ubuntu2', '9,800 kB', '5,642 B', upd],
  'build-essential': ['12.10ubuntu1', '16.4 kB', '4,928 B'],
  'zlib1g-dev': ['1:1.3.dfsg-3.1ubuntu2.1', '1,184 kB', '894 kB', upd],
  'python3-acme': ['2.9.0-1', '441 kB', '99.2 kB', uni],
  'python3-certbot': ['2.9.0-1', '1,180 kB', '281 kB', uni],
  'python3-configargparse': ['1.7-1', '186 kB', '34.5 kB', uni],
  'python3-icu': ['2.12-1build2', '1,126 kB', '211 kB', uni],
  'python3-josepy': ['1.14.0-1', '134 kB', '24.2 kB', uni],
  'python3-parsedatetime': ['2.6-3', '259 kB', '37.6 kB', uni],
  'python3-rfc3339': ['1.1-4', '12.7 kB', '5,764 B', uni],
  'python3-zope.component': ['6.0-1', '311 kB', '57.3 kB', uni],
  'python3-zope.event': ['5.0-0.1', '21.0 kB', '7,780 B', uni],
  'python3-zope.hookable': ['6.0-1build2', '53.7 kB', '12.5 kB', uni],
  'python3-pyinotify': ['0.9.6-2ubuntu1', '189 kB', '24.8 kB', uni],
  whois: ['5.5.22', '274 kB', '51.7 kB'],
  'libnl-3-200': ['3.7.0-0.3build1.1', '98.2 kB', '58.2 kB', upd],
  'libnl-genl-3-200': ['3.7.0-0.3build1.1', '42.2 kB', '12.0 kB', upd],
  'bind9-host': ['1:9.18.28-0ubuntu0.24.04.1', '161 kB', '47.6 kB', upd],
  'bind9-libs': ['1:9.18.28-0ubuntu0.24.04.1', '3,380 kB', '1,240 kB', upd],
  'bind9-dnsutils': ['1:9.18.28-0ubuntu0.24.04.1', '408 kB', '156 kB', upd],
};

const lib = (name: string): Pkg => {
  const [version, size, dl, pool] = LIBS[name];
  const all = /(-doc|-man|^node-|^python3-|-common$|^ssl-cert|^mysql-client-8|^whois$|dns-root|ipadic|^build-essential|^python3-dev)/.test(name) && !/^libnode/.test(name);
  return { version, size, dl, pool: pool ?? 'noble/main', arch: all ? 'all' : 'amd64', desc: `${name} (dependency)`, deps: [], bins: [] };
};

const libEntries: Record<string, Pkg> = {};
for (const name of Object.keys(LIBS)) libEntries[name] = lib(name);

// Meta/dependency wiring and descriptions for the library entries that matter in `apt show` and dependency order.
const set = (name: string, extra: Partial<Pkg>): void => { libEntries[name] = { ...libEntries[name], ...extra }; };
set('git-man', { desc: 'fast, scalable, distributed revision control system (manual pages)', section: 'doc' });
set('liberror-perl', { desc: 'Perl module for error/exception handling in an OO-ish way', section: 'perl' });
set('libnode109', { desc: 'Node.js - shared library', section: 'web' });
set('nodejs-doc', { desc: 'API documentation for Node.js, a JavaScript runtime', section: 'doc' });
set('node-gyp', { deps: [], bins: ['/usr/bin/node-gyp'], desc: 'Node.js native addon build tool' });
set('postgresql-client-common', { desc: 'manager for multiple PostgreSQL client versions', section: 'database' });
set('postgresql-common', {
  desc: 'PostgreSQL database-cluster manager', section: 'database', deps: ['postgresql-client-common', 'ssl-cert'],
  users: [{ name: 'postgres', home: '/var/lib/postgresql', system: true, shell: '/bin/bash', groups: ['ssl-cert'] }],
  groups: ['ssl-cert'],
  setupMsg: "Adding user postgres to group ssl-cert\n\nCreating config file /etc/postgresql-common/createcluster.conf with new version\nBuilding PostgreSQL dictionaries from installed myspell/hunspell packages...\nRemoving obsolete dictionary files:",
  files: {
    '/etc/postgresql-common/createcluster.conf': { data: "# Default values for pg_createcluster(8)\n\n# Cluster data directory\n#data_directory = '/var/lib/postgresql/%v/%c'\n\ncreate_main_cluster = true\n" },
  },
});
set('libpq5', { desc: 'PostgreSQL C client library', section: 'libs' });
set('ssl-cert', { desc: 'simple debconf wrapper for OpenSSL', section: 'misc' });
set('libllvm17t64', { desc: 'Modular compiler and toolchain technologies, runtime library', section: 'libs' });
set('mysql-common', { desc: 'MySQL database common files, e.g. /etc/mysql/my.cnf', section: 'database' });
set('mysql-client-core-8.0', {
  desc: 'MySQL database core client binaries', section: 'database', deps: ['mysql-common'],
  bins: ['/usr/bin/mysql', '/usr/bin/mysqladmin', '/usr/bin/mysqldump', '/usr/bin/mysqlcheck'],
});
set('mysql-client-8.0', { desc: 'MySQL database client binaries', section: 'database', deps: ['mysql-client-core-8.0', 'mysql-common'] });
set('mysql-server-core-8.0', {
  desc: 'MySQL database server binaries', section: 'database',
  deps: ['mysql-common', 'libaio1t64', 'libevent-core-2.1-7t64', 'libevent-pthreads-2.1-7t64', 'libmecab2', 'libprotobuf-lite32t64'],
  bins: ['/usr/sbin/mysqld', '/usr/bin/mysql_secure_installation'],
});
set('redis-tools', { desc: 'Persistent key-value database with network interface (client)', section: 'database', deps: ['libjemalloc2', 'liblzf1'], bins: ['/usr/bin/redis-cli', '/usr/bin/redis-benchmark'] });
set('containerd', {
  desc: 'daemon to control runC', section: 'admin', deps: ['runc'], bins: ['/usr/bin/containerd', '/usr/bin/ctr'], services: ['containerd'],
});
set('runc', { desc: 'Open Container Initiative runtime', section: 'admin', bins: ['/usr/bin/runc'] });
set('docker-buildx', { desc: 'Docker CLI plugin for extended build capabilities with BuildKit', section: 'admin' });
set('docker-compose', { desc: 'define and run multi-container Docker applications', section: 'admin', bins: ['/usr/bin/docker-compose'] });
set('docker-compose-v2', { desc: 'tool for defining and running multi-container applications', section: 'admin' });
set('build-essential', { desc: 'Informational list of build-essential packages', section: 'devel' });
set('python3-setuptools', { desc: 'Python3 Distutils Enhancements', section: 'python' });
set('python3-wheel', { desc: 'built-package format for Python', section: 'python' });
set('python3-dev', { desc: 'header files and a static library for Python (default)', section: 'python', deps: ['libpython3-dev'] });
set('libpython3-dev', { desc: 'header files and a static library for Python (default)', section: 'libdevel', deps: ['zlib1g-dev'] });
set('python3-acme', { desc: "ACME protocol implementation in Python", section: 'python' });
set('python3-certbot', { desc: 'main modules for Certbot', section: 'python', deps: ['python3-acme', 'python3-configargparse', 'python3-icu', 'python3-josepy', 'python3-parsedatetime', 'python3-rfc3339', 'python3-zope.component'] });
set('python3-zope.component', { deps: ['python3-zope.event', 'python3-zope.hookable'] });
set('python3-pyinotify', { desc: 'simple Linux inotify Python bindings', section: 'python' });
set('whois', { desc: 'intelligent WHOIS client', section: 'net', bins: ['/usr/bin/whois'] });
set('bind9-dnsutils', { desc: 'Clients provided with BIND 9', section: 'net', deps: ['bind9-host', 'bind9-libs'], bins: ['/usr/bin/dig', '/usr/bin/nslookup', '/usr/bin/nsupdate'] });
set('bind9-host', { desc: 'DNS Lookup Utility', section: 'net', deps: ['bind9-libs'], bins: ['/usr/bin/host'] });
set('bind9-libs', { desc: 'Shared Libraries used by BIND 9', section: 'libs' });
set('pigz', { desc: 'Parallel Implementation of GZip', section: 'utils', bins: ['/usr/bin/pigz'] });

const PG_VER = '16.4-0ubuntu0.24.04.2';

const PG_HBA = `# PostgreSQL Client Authentication Configuration File
# ===================================================
#
# Refer to the "Client Authentication" section in the PostgreSQL
# documentation for a complete description of this file.  A short
# synopsis follows.
#
# Put your actual configuration here
# ----------------------------------
#
# If you want to allow non-local connections, you need to add more
# "host" records.  In that case you will also need to make PostgreSQL
# listen on a non-local interface via the listen_addresses
# configuration parameter, or via the -i or -h command line switches.

# DO NOT DISABLE!
# If you change this first entry you will need to make sure that the
# database superuser can access the database using some other method.
# Noninteractive access to all databases is required during automatic
# maintenance (custom daily cronjobs, replication, and similar tasks).
#
# Database administrative login by Unix domain socket
local   all             postgres                                peer

# TYPE  DATABASE        USER            ADDRESS                 METHOD

# "local" is for Unix domain socket connections only
local   all             all                                     peer
# IPv4 local connections:
host    all             all             127.0.0.1/32            scram-sha-256
# IPv6 local connections:
host    all             all             ::1/128                 scram-sha-256
# Allow replication connections from localhost, by a user with the
# replication privilege.
local   replication     all                                     peer
host    replication     all             127.0.0.1/32            scram-sha-256
host    replication     all             ::1/128                 scram-sha-256
`;

const PG_CONF = `# -----------------------------
# PostgreSQL configuration file
# -----------------------------
#
# This file consists of lines of the form:
#
#   name = value
#
# (The "=" is optional.)  Whitespace may be used.  Comments are introduced with
# "#" anywhere on a line.  The complete list of parameter names and allowed
# values can be found in the PostgreSQL documentation.

#------------------------------------------------------------------------------
# FILE LOCATIONS
#------------------------------------------------------------------------------

data_directory = '/var/lib/postgresql/16/main'		# use data in another directory
hba_file = '/etc/postgresql/16/main/pg_hba.conf'	# host-based authentication file
ident_file = '/etc/postgresql/16/main/pg_ident.conf'	# ident configuration file

# If external_pid_file is not explicitly set, no extra PID file is written.
external_pid_file = '/var/run/postgresql/16-main.pid'			# write an extra PID file

#------------------------------------------------------------------------------
# CONNECTIONS AND AUTHENTICATION
#------------------------------------------------------------------------------

# - Connection Settings -

#listen_addresses = 'localhost'		# what IP address(es) to listen on;
					# comma-separated list of addresses;
					# defaults to 'localhost'; use '*' for all
					# (change requires restart)
port = 5432				# (change requires restart)
max_connections = 100			# (change requires restart)
#reserved_connections = 0		# (change requires restart)
#superuser_reserved_connections = 3	# (change requires restart)
unix_socket_directories = '/var/run/postgresql'	# comma-separated list of directories

# - SSL -

ssl = on
ssl_cert_file = '/etc/ssl/certs/ssl-cert-snakeoil.pem'
ssl_key_file = '/etc/ssl/private/ssl-cert-snakeoil.key'

#------------------------------------------------------------------------------
# RESOURCE USAGE (except WAL)
#------------------------------------------------------------------------------

# - Memory -

shared_buffers = 128MB			# min 128kB
dynamic_shared_memory_type = posix	# the default is usually the first option

#------------------------------------------------------------------------------
# REPORTING AND LOGGING
#------------------------------------------------------------------------------

log_line_prefix = '%m [%p] %q%u@%d '		# special values:
log_timezone = 'Etc/UTC'

#------------------------------------------------------------------------------
# CLIENT CONNECTION DEFAULTS
#------------------------------------------------------------------------------

datestyle = 'iso, mdy'
timezone = 'Etc/UTC'
lc_messages = 'C.UTF-8'			# locale for system error message
lc_monetary = 'C.UTF-8'			# locale for monetary formatting
lc_numeric = 'C.UTF-8'			# locale for number formatting
lc_time = 'C.UTF-8'				# locale for time formatting
default_text_search_config = 'pg_catalog.english'

#------------------------------------------------------------------------------
# CONFIG FILE INCLUDES
#------------------------------------------------------------------------------

include_dir = 'conf.d'			# include files ending in '.conf' from
`;

const MYSQLD_CNF = `#
# The MySQL database server configuration file.
#
# One can use all long options that the program supports.
# Run program with --help to get a list of available options and with
# --print-defaults to see which it would actually understand and use.
#
# For explanations see
# http://dev.mysql.com/doc/mysql/en/server-system-variables.html

# Here is entries for some specific programs
# The following values assume you have at least 32M ram

[mysqld]
#
# * Basic Settings
#
user		= mysql
# pid-file	= /var/run/mysqld/mysqld.pid
# socket	= /var/run/mysqld/mysqld.sock
# port		= 3306
# datadir	= /var/lib/mysql

# If MySQL is running as a replication slave, this should be
# changed. Ref https://dev.mysql.com/doc/refman/8.0/en/server-system-variables.html#sysvar_tmpdir
# tmpdir		= /tmp
#
# Instead of skip-networking the default is now to listen only on
# localhost which is more compatible and is not less secure.
bind-address		= 127.0.0.1
mysqlx-bind-address	= 127.0.0.1
#
# * Fine Tuning
#
key_buffer_size		= 16M
# max_allowed_packet	= 64M
# thread_stack		= 256K

# thread_cache_size       = -1

# This replaces the startup script and checks MyISAM tables if needed
# the first time they are touched
myisam-recover-options  = BACKUP

# max_connections        = 151

# table_open_cache       = 4000

#
# * Logging and Replication
#
# Both location gets rotated by the cronjob.
#
# Log all queries
# Be aware that this log type is a performance killer.
# general_log_file        = /var/log/mysql/query.log
# general_log             = 1
#
# Error log - should be very few entries.
#
log_error = /var/log/mysql/error.log
`;

const REDIS_CONF = `# Redis configuration file example.
#
# Note that in order to read the configuration file, Redis must be
# started with the file path as first argument:
#
# ./redis-server /path/to/redis.conf

################################## NETWORK #####################################

# By default, if no "bind" configuration directive is specified, Redis listens
# for connections from all available network interfaces on the host machine.
bind 127.0.0.1 -::1

# Protected mode is a layer of security protection, in order to avoid that
# Redis instances left open on the internet are accessed and exploited.
protected-mode yes

# Accept connections on the specified port, default is 6379 (IANA #815344).
port 6379

################################# GENERAL #####################################

# By default Redis does not run as a daemon. Use 'yes' if you need it.
daemonize yes

supervised auto

pidfile /var/run/redis/redis-server.pid

loglevel notice

logfile /var/log/redis/redis-server.log

databases 16

################################ SNAPSHOTTING  ################################

save 3600 1 300 100 60 10000

dir /var/lib/redis

################################## SECURITY ###################################

# requirepass foobared
`;

const FAIL2BAN_JAIL = `#
# WARNING: heavily refactored in 0.9.0 release.  Please review and
#          customize settings for your setup.
#
# Changes:  in most of the cases you should not modify this
#           file, but provide customizations in jail.local file,
#           or separate .conf files under jail.d/ directory, e.g.:
#
# HOW TO ACTIVATE JAILS:
#
# YOU SHOULD NOT MODIFY THIS FILE.
#
# It will probably be overwritten or improved in a distribution update.
#
# Provide customizations in a jail.local file or a jail.d/customisation.local.
# For example to change the default bantime for all jails and to enable the
# ssh-iptables jail the following (uncommented) would appear in the .local file.
# See man 5 jail.conf for details.
#
# [DEFAULT]
# bantime = 1h
#
# [sshd]
# enabled = true
#
# See jail.conf(5) man page for more information

[INCLUDES]

before = paths-debian.conf

[DEFAULT]

ignorself = true
ignoreip = 127.0.0.1/8 ::1

bantime  = 10m
findtime  = 10m
maxretry = 5

backend = auto
usedns = warn
logencoding = auto
enabled = false

[sshd]

# To use more aggressive sshd modes set filter parameter "mode" in jail.local:
# normal (default), ddos, extra or aggressive (combines all).
port    = ssh
logpath = %(sshd_log)s
backend = %(sshd_backend)s
`;

const FAIL2BAN_DEFAULTS = `[DEFAULT]
banaction = nftables
banaction_allports = nftables[type=allports]
backend = systemd

[sshd]
enabled = true
`;

const FAIL2BAN_CONF = `# Fail2Ban main configuration file
#
# [DEFAULT]
loglevel = INFO
logtarget = /var/log/fail2ban.log
syslogsocket = auto
socket = /run/fail2ban/fail2ban.sock
pidfile = /run/fail2ban/fail2ban.pid
dbfile = /var/lib/fail2ban/fail2ban.sqlite3
dbpurgeage = 1d
`;

function pgPostInstall(m: Machine): void {
  mkdirOwned(m, '/var/lib/postgresql/16/main', 'postgres:postgres', 0o700);
  mkdirOwned(m, '/var/lib/postgresql', 'postgres:postgres', 0o755);
  mkdirOwned(m, '/var/log/postgresql', 'root:adm', 0o1775);
  touchLog(m, '/var/log/postgresql/postgresql-16-main.log', 'postgres:adm', 0o640);
  mkdirOwned(m, '/etc/postgresql/16/main/conf.d', 'postgres:postgres', 0o755);
  for (const f of ['postgresql.conf', 'pg_hba.conf', 'pg_ident.conf', 'environment', 'pg_ctl.conf', 'start.conf']) {
    try { chownByName(m, `/etc/postgresql/16/main/${f}`, 'postgres', 'postgres'); } catch { /* missing */ }
  }
  try { m.fs.chmod('/etc/postgresql/16/main/pg_hba.conf', 0o640, ROOT); } catch { /* missing */ }
  mkdirOwned(m, '/var/run/postgresql', 'postgres:postgres', 0o2775);
}

function mysqlPostInstall(m: Machine): void {
  mkdirOwned(m, '/var/lib/mysql', 'mysql:mysql', 0o750);
  mkdirOwned(m, '/var/log/mysql', 'mysql:adm', 0o750);
  touchLog(m, '/var/log/mysql/error.log', 'mysql:adm', 0o640);
  mkdirOwned(m, '/var/run/mysqld', 'mysql:mysql', 0o755);
}

function redisPostInstall(m: Machine): void {
  mkdirOwned(m, '/var/lib/redis', 'redis:redis', 0o750);
  mkdirOwned(m, '/var/log/redis', 'redis:adm', 0o750);
  touchLog(m, '/var/log/redis/redis-server.log', 'redis:adm', 0o640);
  try { chownByName(m, '/etc/redis/redis.conf', 'redis', 'redis'); m.fs.chmod('/etc/redis/redis.conf', 0o640, ROOT); } catch { /* missing */ }
}

function dockerGroupMsg(m: Machine): string {
  let gid = '';
  try {
    const l = m.fs.readFile('/etc/group', ROOT).split('\n').find((x) => x.startsWith('docker:'));
    gid = l ? l.split(':')[2] : '';
  } catch { /* none */ }
  return `Adding group \`docker' (GID ${gid}) ...\nDone.`;
}

const DOCKER_CE_VER = '5:27.3.1-1~ubuntu.24.04~noble';
const DOCKER_LIST = '/etc/apt/sources.list.d/docker.list';
const docker = (version: string, size: string, dl: string, desc: string, extra: Partial<Pkg> = {}): Pkg =>
  pk(version, size, dl, desc, { pool: 'noble/stable', section: 'admin', requires: DOCKER_LIST, ...extra });

const GIT_VER = '1:2.43.0-1ubuntu7.1';

const PHP_META = '2:8.3+93ubuntu2';
const PHP_VER = '8.3.6-0ubuntu0.24.04.3';
/** apt install php on a real server picks libapache2-mod-php8.3 (and apache2, which takes port 80) unless php-fpm is chosen. */
const PHP_NOTE = '\x1b[2m[lab] on a real server `apt install php` pulls in apache2 (which takes port 80 from nginx); install php-fpm to avoid it. The lab installs php8.3-fpm instead.\x1b[0m';
const PHP_INI = '[PHP]\n\n;;;;;;;;;;;;;;;;;;;\n; About php.ini   ;\n;;;;;;;;;;;;;;;;;;;\n\nengine = On\nshort_open_tag = Off\nmemory_limit = 128M\npost_max_size = 8M\nupload_max_filesize = 2M\nmax_execution_time = 30\ndisplay_errors = Off\n;cgi.fix_pathinfo=1\n';
const PHP_POOL = '; Start a new pool named \'www\'.\n[www]\n\nuser = www-data\ngroup = www-data\n\nlisten = /run/php/php8.3-fpm.sock\n\nlisten.owner = www-data\nlisten.group = www-data\n;listen.mode = 0660\n\npm = dynamic\npm.max_children = 5\npm.start_servers = 2\npm.min_spare_servers = 1\npm.max_spare_servers = 3\n';
const PHP_FPM_UNIT = '[Unit]\nDescription=The PHP 8.3 FastCGI Process Manager\nDocumentation=man:php-fpm8.3(8)\nAfter=network.target\n\n[Service]\nType=notify\nExecStart=/usr/sbin/php-fpm8.3 --nodaemonize --fpm-config /etc/php/8.3/fpm/php-fpm.conf\nExecReload=/bin/kill -USR2 $MAINPID\n\n[Install]\nWantedBy=multi-user.target\n';

export const DATA_PKGS: Record<string, Pkg> = {
  ...libEntries,

  // ----- preinstalled packages (listed so search/show/policy know them) -----
  curl: pk('8.5.0-2ubuntu10.6', '534 kB', '227 kB', 'command line tool for transferring data with URL syntax', { pool: upd, section: 'web', bins: ['/usr/bin/curl'] }),
  wget: pk('1.21.4-1ubuntu4.1', '941 kB', '368 kB', 'retrieves files from the web', { pool: upd, section: 'web', bins: ['/usr/bin/wget'] }),
  nano: pk('7.2-2build1', '2,119 kB', '280 kB', 'small, friendly text editor inspired by Pico', { section: 'editors', bins: ['/usr/bin/nano'] }),
  vim: pk('2:9.1.0016-1ubuntu7.5', '3,675 kB', '1,879 kB', 'Vi IMproved - enhanced vi editor', { pool: upd, section: 'editors', bins: ['/usr/bin/vim'] }),
  ufw: pk('0.36.2-6', '880 kB', '169 kB', 'program for managing a Netfilter firewall', { section: 'net', arch: 'all', bins: ['/usr/sbin/ufw'] }),
  python3: pk('3.12.3-0ubuntu2', '60.5 kB', '23.0 kB', 'interactive high-level object-oriented language (default python3 version)', { pool: upd, section: 'python', bins: ['/usr/bin/python3'] }),

  // ----- git -----
  git: pk(GIT_VER, '22.2 MB', '3,680 kB', 'fast, scalable, distributed revision control system', {
    pool: upd, section: 'vcs', deps: ['git-man', 'liberror-perl'], bins: ['/usr/bin/git'],
    suggests: ['gettext-base', 'git-daemon-run', 'git-daemon-sysvinit', 'git-doc', 'git-email', 'git-gui', 'gitk', 'gitweb', 'git-cvs', 'git-mediawiki', 'git-svn'],
    files: { '/etc/gitconfig': { data: '' } },
  }),

  // ----- Node.js (Ubuntu's own packages; see applyNodesource for the NodeSource repo) -----
  nodejs: pk('18.19.1+dfsg-6ubuntu5', '1,081 kB', '306 kB', 'evented I/O for V8 javascript - runtime executable', {
    pool: uni, section: 'web', suggests: ['npm'],
    deps: ['libcares2', 'libnode109', 'node-acorn', 'node-cjs-module-lexer', 'node-undici', 'node-xtend', 'nodejs-doc'],
    bins: ['/usr/bin/node', '/usr/bin/nodejs'],
  }),
  npm: pk('9.2.0~ds1-2', '1,726 kB', '2,364 kB', 'package manager for Node.js', {
    pool: uni, section: 'web', arch: 'all',
    deps: ['nodejs', 'node-gyp', 'node-abbrev', 'node-agent-base', 'node-archy', 'node-chownr', 'node-cli-table', 'node-colors', 'node-debug',
      'node-glob', 'node-graceful-fs', 'node-inherits', 'node-ini', 'node-lodash', 'node-mkdirp', 'node-ms', 'node-nopt', 'node-once', 'node-read',
      'node-rimraf', 'node-semver', 'node-ssri', 'node-tar', 'node-which', 'node-wrappy', 'node-yallist'],
    bins: ['/usr/bin/npm', '/usr/bin/npx'],
  }),

  // ----- PostgreSQL -----
  postgresql: pk('16+257build1', '71.7 kB', '11.4 kB', 'object-relational SQL database (supported version)', {
    pool: 'noble/main', section: 'database', arch: 'all', deps: ['postgresql-16', 'postgresql-client-16', 'postgresql-common'],
    suggests: ['postgresql-doc'], services: ['postgresql'],
  }),
  'postgresql-16': pk(PG_VER, '50.4 MB', '16.4 MB', 'The World\'s Most Advanced Open Source Relational Database', {
    pool: upd, section: 'database', deps: ['libllvm17t64', 'libpq5', 'postgresql-client-16', 'postgresql-common', 'ssl-cert'],
    suggests: ['postgresql-doc-16'],
    bins: ['/usr/lib/postgresql/16/bin/postgres', '/usr/lib/postgresql/16/bin/initdb', '/usr/lib/postgresql/16/bin/pg_ctl'],
    setupMsg: 'Creating new PostgreSQL cluster 16/main ...\n/usr/lib/postgresql/16/bin/initdb -D /var/lib/postgresql/16/main --auth-local peer --auth-host scram-sha-256 --no-instructions\nThe files belonging to this database system will be owned by user "postgres".\nThis user must also own the server process.\n\nThe database cluster will be initialized with locale "C.UTF-8".\nThe default database encoding has accordingly been set to "UTF8".\nThe default text search configuration will be set to "english".\n\nData page checksums are disabled.\n\nfixing permissions on existing directory /var/lib/postgresql/16/main ... ok\ncreating subdirectories ... ok\nselecting dynamic shared memory implementation ... posix\nselecting default max_connections ... 100\nselecting default shared_buffers ... 128MB\nselecting default time zone ... Etc/UTC\ncreating configuration files ... ok\nrunning bootstrap script ... ok\nperforming post-bootstrap initialization ... ok\nsyncing data to disk ... ok',
    files: {
      '/etc/postgresql/16/main/postgresql.conf': { data: PG_CONF },
      '/etc/postgresql/16/main/pg_hba.conf': { data: PG_HBA, mode: 0o640 },
      '/etc/postgresql/16/main/pg_ident.conf': { data: '# PostgreSQL Ident Authentication Maps\n# ====================================\n#\n# MAPNAME       SYSTEM-USERNAME         PG-USERNAME\n' },
      '/etc/postgresql/16/main/environment': { data: '# environment variables for postgres processes\n# This file has the same syntax as postgresql.conf:\n#  VARIABLE = simple_value\n#  VARIABLE2 = \'any value!\'\n' },
      '/etc/postgresql/16/main/start.conf': { data: '# Automatic startup configuration\n# auto: automatically start the cluster\n# manual: manual startup with pg_ctlcluster/postgresql@.service only\n# disabled: refuse to start cluster\n# See pg_createcluster(1) for details. When running from systemd,\n# invoke \'systemctl daemon-reload\' after editing this file.\n\nauto\n' },
      '/etc/postgresql/16/main/pg_ctl.conf': { data: '# Automatic startup configuration\n# pg_ctl options\n' },
    },
    postInstall: pgPostInstall,
  }),
  'postgresql-client-16': pk(PG_VER, '5,164 kB', '1,266 kB', 'front-end programs for PostgreSQL 16', {
    pool: upd, section: 'database', deps: ['libpq5', 'postgresql-client-common'],
    bins: ['/usr/bin/psql', '/usr/bin/pg_dump', '/usr/bin/pg_dumpall', '/usr/bin/pg_restore', '/usr/bin/createdb', '/usr/bin/createuser', '/usr/bin/dropdb', '/usr/bin/dropuser'],
  }),

  // ----- MySQL -----
  'mysql-server': pk('8.0.40-0ubuntu0.24.04.1', '107 kB', '9,466 B', 'MySQL database server (metapackage depending on the latest version)', {
    pool: upd, section: 'database', arch: 'all', deps: ['mysql-server-8.0', 'mysql-client-8.0'],
  }),
  'mysql-server-8.0': pk('8.0.40-0ubuntu0.24.04.1', '105 MB', '1,366 kB', 'MySQL database server binaries and system database setup', {
    pool: upd, section: 'database', preconf: true,
    deps: ['mysql-client-8.0', 'mysql-client-core-8.0', 'mysql-common', 'mysql-server-core-8.0', 'libcgi-fast-perl', 'libcgi-pm-perl', 'libevent-pthreads-2.1-7t64',
      'libfcgi-bin', 'libfcgi-perl', 'libfcgi0t64', 'libhtml-template-perl', 'mecab-ipadic', 'mecab-ipadic-utf8', 'mecab-utils'],
    suggests: ['mailx', 'tinyca'],
    services: ['mysql'],
    users: [{ name: 'mysql', home: '/nonexistent', system: true, shell: '/bin/false' }],
    bins: ['/usr/bin/mysqld_safe'],
    setupMsg: 'update-alternatives: using /etc/mysql/mysql.cnf to provide /etc/mysql/my.cnf (my.cnf) in auto mode\nRenaming removed key_buffer and myisam-recover options (if present)',
    files: {
      '/etc/mysql/my.cnf': { data: '', link: '/etc/alternatives/my.cnf' },
      '/etc/alternatives/my.cnf': { data: '', link: '/etc/mysql/mysql.cnf' },
      '/etc/mysql/mysql.cnf': { data: '# Copyright (c) 2014, 2024, Oracle and/or its affiliates.\n#\n# The MySQL  Client configuration file.\n#\n# For explanations see\n# http://dev.mysql.com/doc/mysql/en/server-system-variables.html\n\n[mysql]\n\n!includedir /etc/mysql/conf.d/\n!includedir /etc/mysql/mysql.conf.d/\n' },
      '/etc/mysql/conf.d/mysql.cnf': { data: '[mysql]\n' },
      '/etc/mysql/conf.d/mysqldump.cnf': { data: '[mysqldump]\nquick\nquote-names\nmax_allowed_packet\t= 16M\n' },
      '/etc/mysql/mysql.conf.d/mysqld.cnf': { data: MYSQLD_CNF },
    },
    postInstall: mysqlPostInstall,
  }),

  // ----- Redis -----
  'redis-server': pk('5:7.0.15-1build2', '3,286 kB', '75.5 kB', 'Persistent key-value database with network interface', {
    pool: uni, section: 'database', deps: ['redis-tools'], suggests: ['ruby-redis'],
    services: ['redis-server'], bins: ['/usr/bin/redis-server', '/usr/bin/redis-check-aof', '/usr/bin/redis-check-rdb', '/usr/bin/redis-sentinel'],
    users: [{ name: 'redis', home: '/var/lib/redis', system: true, shell: '/usr/sbin/nologin' }],
    files: { '/etc/redis/redis.conf': { data: REDIS_CONF, mode: 0o640 }, '/etc/redis/sentinel.conf': { data: '# Example sentinel.conf\nport 26379\n' } },
    postInstall: redisPostInstall,
  }),

  // ----- Docker (Ubuntu's docker.io, and the docker-ce family from get.docker.com) -----
  'docker.io': pk('26.1.3-0ubuntu1~24.04.1', '115 MB', '29.1 MB', 'Linux container runtime', {
    pool: uni, section: 'admin',
    deps: ['bridge-utils', 'containerd', 'dns-root-data', 'dnsmasq-base', 'pigz', 'runc', 'ubuntu-fan'],
    suggests: ['ifupdown', 'aufs-tools', 'cgroupfs-mount', 'cgroup-lite', 'debootstrap', 'docker-buildx', 'docker-compose-v2', 'docker-doc', 'rinse', 'zfs-fuse', 'zfsutils'],
    bins: ['/usr/bin/docker', '/usr/sbin/dockerd', '/usr/bin/docker-proxy', '/usr/bin/docker-init'],
    services: ['docker'], groups: ['docker'],
    setupMsg: dockerGroupMsg,
  }),
  'docker-ce': docker(DOCKER_CE_VER, '105 MB', '25.9 MB', 'Docker: the open-source application container engine', {
    deps: ['containerd.io', 'docker-ce-cli'], bins: ['/usr/bin/docker', '/usr/sbin/dockerd', '/usr/bin/docker-proxy', '/usr/bin/docker-init'],
    services: ['docker'], groups: ['docker'], setupMsg: dockerGroupMsg,
    suggests: ['cgroupfs-mount', 'cgroup-lite', 'git', 'pigz', 'xz-utils'],
  }),
  'docker-ce-cli': docker(DOCKER_CE_VER, '98.3 MB', '15.0 MB', 'Docker CLI: the open-source application container engine', {}),
  'containerd.io': docker('1.7.22-1', '117 MB', '29.5 MB', 'An open and reliable container runtime', {
    bins: ['/usr/bin/containerd', '/usr/bin/runc', '/usr/bin/ctr'], services: ['containerd'],
  }),
  'docker-compose-plugin': docker('2.29.7-1~ubuntu.24.04~noble', '63.0 MB', '13.3 MB', 'Docker Compose (V2) plugin for the Docker CLI.', {}),
  'docker-buildx-plugin': docker('0.17.1-1~ubuntu.24.04~noble', '57.1 MB', '14.2 MB', 'Docker Buildx plugin for the Docker CLI.', {}),
  'docker-ce-rootless-extras': docker(DOCKER_CE_VER, '29.7 MB', '9,567 kB', 'Rootless support for Docker.', {}),

  // ----- Python tooling -----
  'python3-pip': pk('24.0+dfsg-1ubuntu1.1', '5,812 kB', '1,317 kB', 'Python package installer', {
    pool: upd, section: 'python', arch: 'all',
    deps: ['build-essential', 'python3-dev', 'python3-setuptools', 'python3-wheel'],
    bins: ['/usr/bin/pip', '/usr/bin/pip3'],
  }),

  'python3-venv': pk('3.12.3-0ubuntu2', '7,168 B', '1,034 B', 'venv module for python3 (default python3 version)', {
    pool: upd, section: 'python', deps: ['python3.12-venv'],
  }),
  'python3.12-venv': pk('3.12.3-1ubuntu0.5', '28.7 kB', '5,676 B', 'Interactive high-level object-oriented language (pyvenv binary, version 3.12)', {
    pool: upd, section: 'python', deps: ['python3-pip-whl', 'python3-setuptools-whl'], bins: ['/usr/bin/pyvenv-3.12'],
  }),
  'python3-pip-whl': pk('24.0+dfsg-1ubuntu1.1', '1,822 kB', '1,703 kB', 'Python package installer (pip universal wheel)', { pool: upd, section: 'python', arch: 'all' }),
  'python3-setuptools-whl': pk('68.1.2-2ubuntu1.1', '793 kB', '716 kB', 'Python Distutils Enhancements (wheel package)', { pool: upd, section: 'python', arch: 'all' }),
  'python-is-python3': pk('3.11.4-1', '10.2 kB', '2,792 B', 'symlinks /usr/bin/python to python3', { pool: 'noble/main', section: 'python', arch: 'all', bins: ['/usr/bin/python'] }),

  // ----- PHP 8.3 (Ubuntu's php metapackages; see PHP_NOTE) -----
  php: pk(PHP_META, '12.3 kB', '4,086 B', 'server-side, HTML-embedded scripting language (default)', { section: 'php', arch: 'all', deps: ['php8.3'] }),
  'php-cli': pk(PHP_META, '12.3 kB', '4,140 B', 'command-line interpreter for the PHP scripting language (default)', { section: 'php', arch: 'all', deps: ['php8.3-cli'] }),
  'php-fpm': pk(PHP_META, '12.3 kB', '4,148 B', 'server-side, HTML-embedded scripting language (FPM-CGI binary) (default)', { section: 'php', arch: 'all', deps: ['php8.3-fpm'] }),
  'php-common': pk('2:93ubuntu2', '45.1 kB', '13.9 kB', 'Common files for PHP packages', { section: 'php', arch: 'all', dirs: ['/usr/lib/php'] }),
  'php8.3': pk(PHP_VER, '73.7 kB', '9,950 B', 'server-side, HTML-embedded scripting language (metapackage)', {
    pool: upd, section: 'php', arch: 'all', deps: ['php8.3-fpm', 'php8.3-common'], setupMsg: PHP_NOTE,
  }),
  'php8.3-common': pk(PHP_VER, '9,838 kB', '740 kB', 'documentation, examples and common module for PHP', { pool: upd, section: 'php', deps: ['php-common'] }),
  'php8.3-opcache': pk(PHP_VER, '1,284 kB', '371 kB', 'Zend OpCache module for PHP', { pool: upd, section: 'php', deps: ['php8.3-common'] }),
  'php8.3-readline': pk(PHP_VER, '93.2 kB', '13.5 kB', 'readline module for PHP', { pool: upd, section: 'php', deps: ['php8.3-common', 'libedit2'] }),
  'php8.3-cli': pk(PHP_VER, '5,672 kB', '1,915 kB', 'command-line interpreter for the PHP scripting language', {
    pool: upd, section: 'php', deps: ['php8.3-common', 'php8.3-opcache', 'php8.3-readline'], suggests: ['php-pear'],
    bins: ['/usr/bin/php8.3', '/usr/bin/php'],
    files: { '/etc/php/8.3/cli/php.ini': { data: PHP_INI } },
  }),
  'php8.3-fpm': pk(PHP_VER, '5,744 kB', '1,924 kB', 'server-side, HTML-embedded scripting language (FPM-CGI binary)', {
    pool: upd, section: 'php', deps: ['php8.3-cli', 'php8.3-common', 'php8.3-opcache', 'php8.3-readline'], suggests: ['php-pear'],
    bins: ['/usr/sbin/php-fpm8.3'], services: ['php8.3-fpm'],
    files: {
      '/usr/lib/systemd/system/php8.3-fpm.service': { data: PHP_FPM_UNIT },
      '/etc/php/8.3/fpm/php.ini': { data: PHP_INI },
      '/etc/php/8.3/fpm/php-fpm.conf': { data: ';;;;;;;;;;;;;;;;;;;;;\n; FPM Configuration ;\n;;;;;;;;;;;;;;;;;;;;;\n\n[global]\npid = /run/php/php8.3-fpm.pid\nerror_log = /var/log/php8.3-fpm.log\n\ninclude=/etc/php/8.3/fpm/pool.d/*.conf\n' },
      '/etc/php/8.3/fpm/pool.d/www.conf': { data: PHP_POOL },
    },
    postInstall: (m) => {
      mkdirOwned(m, '/run/php', 'www-data:www-data', 0o755);
      try { m.fs.writeFile('/run/php/php8.3-fpm.sock', '', ROOT, { mode: 0o660 }); chownByName(m, '/run/php/php8.3-fpm.sock', 'www-data', 'www-data'); } catch { /* there */ }
      try { m.fs.symlink('/etc/alternatives/php-fpm.sock', '/run/php/php-fpm.sock', ROOT); } catch { /* there */ }
      try { m.fs.mkdir('/etc/alternatives', ROOT, { parents: true }); m.fs.symlink('/run/php/php8.3-fpm.sock', '/etc/alternatives/php-fpm.sock', ROOT); } catch { /* there */ }
      touchLog(m, '/var/log/php8.3-fpm.log', 'root:root', 0o600);
    },
  }),

  // ----- certbot -----
  certbot: pk('2.9.0-1', '90.1 kB', '23.2 kB', 'automatically configure HTTPS using Let\'s Encrypt', {
    pool: uni, section: 'web', arch: 'all', deps: ['python3-certbot'], suggests: ['python-certbot-doc', 'python3-certbot-apache'],
    bins: ['/usr/bin/certbot'], services: ['certbot.timer'],
    dirs: ['/etc/letsencrypt', '/etc/letsencrypt/renewal-hooks/pre', '/etc/letsencrypt/renewal-hooks/post', '/etc/letsencrypt/renewal-hooks/deploy', '/var/log/letsencrypt'],
  }),
  'python3-certbot-nginx': pk('2.9.0-1', '80.1 kB', '23.4 kB', 'Nginx plugin for Certbot', {
    pool: uni, section: 'python', arch: 'all', deps: ['certbot'],
  }),

  // ----- fail2ban -----
  fail2ban: pk('1.0.2-3ubuntu0.1', '1,870 kB', '408 kB', 'ban hosts that cause multiple authentication errors', {
    pool: uniUpd, section: 'net', arch: 'all', deps: ['python3-pyinotify', 'whois'],
    suggests: ['mailx', 'monit', 'sqlite3', 'python3-systemd'], bins: ['/usr/bin/fail2ban-client', '/usr/bin/fail2ban-server', '/usr/bin/fail2ban-regex'],
    services: ['fail2ban'],
    files: {
      '/etc/fail2ban/jail.conf': { data: FAIL2BAN_JAIL },
      '/etc/fail2ban/fail2ban.conf': { data: FAIL2BAN_CONF },
      '/etc/fail2ban/jail.d/defaults-debian.conf': { data: FAIL2BAN_DEFAULTS },
    },
    dirs: ['/etc/fail2ban/filter.d', '/etc/fail2ban/action.d'],
  }),

  // ----- small tools -----
  hello: pk('2.10-3build2', '280 kB', '28.7 kB', 'example package based on GNU hello', { section: 'devel', pool: uni, bins: ['/usr/bin/hello'] }),
  htop: pk('3.3.0-4build1', '439 kB', '183 kB', 'interactive processes viewer', { section: 'utils', deps: ['libnl-3-200', 'libnl-genl-3-200'], bins: ['/usr/bin/htop'] }),
  tree: pk('2.1.1-2ubuntu3', '115 kB', '47.7 kB', 'displays directory tree, in color', { section: 'utils', pool: uni, bins: ['/usr/bin/tree'] }),
  unzip: pk('6.0-28ubuntu4.1', '392 kB', '174 kB', 'De-archiver for .zip files', { pool: upd, section: 'utils', bins: ['/usr/bin/unzip', '/usr/bin/zipinfo'] }),
  zip: pk('3.0-13ubuntu0.1', '605 kB', '176 kB', 'Archiver for .zip files', { pool: upd, section: 'utils', bins: ['/usr/bin/zip'] }),
  'net-tools': pk('2.10-0.1ubuntu4', '1,010 kB', '204 kB', 'NET-3 networking toolkit', { section: 'net', bins: ['/usr/bin/netstat', '/usr/sbin/ifconfig', '/usr/sbin/route', '/usr/sbin/arp'] }),
  dnsutils: pk('1:9.18.28-0ubuntu0.24.04.1', '48.1 kB', '3,820 B', 'Transitional package for bind9-dnsutils', {
    pool: upd, section: 'oldlibs', arch: 'all', deps: ['bind9-dnsutils'],
  }),
};
