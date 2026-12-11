// The few external sites the lab answers for (everything else: no internet). Scripts that curl downloads
// carry a `# lab:<handler>` line so bash/sh run the simulated effect (see registerLabScript).
import type { Machine } from '../core/machine';
import type { HttpReq, HttpResp } from './nginx-serve';
import { httpDate } from './nginx-serve';

export interface Site { ip: string; answer(req: HttpReq, m: Machine): HttpResp }

const SERVER_IP = '203.0.113.10';

function resp(m: Machine, status: number, type: string, body: string, extra: Record<string, string> = {}, server?: string): HttpResp {
  const headers: Record<string, string> = {};
  if (server) headers.Server = server;
  headers.Date = httpDate(m.now());
  headers['Content-Type'] = type;
  headers['Content-Length'] = String(new TextEncoder().encode(body).length);
  Object.assign(headers, extra);
  return { status, headers, body };
}

const EXAMPLE = `<!doctype html>
<html>
<head>
    <title>Example Domain</title>

    <meta charset="utf-8" />
    <meta http-equiv="Content-type" content="text/html; charset=utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
</head>

<body>
<div>
    <h1>Example Domain</h1>
    <p>This domain is for use in illustrative examples in documents. You may use this
    domain in literature without prior coordination or asking for permission.</p>
    <p><a href="https://www.iana.org/domains/example">More information...</a></p>
</div>
</body>
</html>
`;

const GITHUB = `<!DOCTYPE html>
<html lang="en" data-color-mode="auto" data-light-theme="light" data-dark-theme="dark">
  <head>
    <meta charset="utf-8">
    <title>GitHub · Build and ship software on a single, collaborative platform · GitHub</title>
    <meta name="description" content="Join the world's most widely adopted, AI-powered developer platform where millions of developers, businesses, and the largest open source community build software that advances humanity.">
  </head>
  <body class="logged-out env-production page-responsive header-overlay home-campaign">
    <!-- [lab] the rest of the page is not part of this lab -->
  </body>
</html>
`;

/** NodeSource setup_N.x (2024 "distributions" script, abbreviated). */
export function nodesourceScript(version: string, major: number): string {
  return `#!/bin/bash
# lab:nodesource ${major}

# Logger Function
log() {
  local message="$1"
  local type="$2"
  local timestamp=$(date +"%Y-%m-%d %H:%M:%S")
  local color
  local endcolor="\\033[0m"

  case "$type" in
    "info") color="\\033[38;5;79m" ;;
    "success") color="\\033[1;32m" ;;
    "error") color="\\033[1;31m" ;;
    *) color="\\033[1;34m" ;;
  esac

  echo -e "\${color}\${timestamp} - \${message}\${endcolor}"
}

# Error handler function
handle_error() {
  local exit_code=$1
  local error_message="$2"
  log "Error: $error_message (Exit Code: $exit_code)" "error"
  exit $exit_code
}

# Function to check for command availability
command_exists() {
  command -v "$1" &> /dev/null
}

check_os() {
    if ! [ -f "/etc/debian_version" ]; then
        echo "Error: This script is only supported on Debian-based systems."
        exit 1
    fi
}

# Function to Install the script pre-requisites
install_pre_reqs() {
    log "Installing pre-requisites" "info"

    # Run 'apt-get update'
    if ! apt-get update -y; then
        handle_error "$?" "Failed to run 'apt-get update'"
    fi

    # Run 'apt-get install'
    if ! apt-get install -y apt-transport-https ca-certificates curl gnupg; then
        handle_error "$?" "Failed to install packages"
    fi

    mkdir -p /usr/share/keyrings
    rm -f /usr/share/keyrings/nodesource.gpg || true
    rm -f /etc/apt/sources.list.d/nodesource.list || true

    # Run 'curl' and 'gpg' to download and import the NodeSource signing key
    if ! curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key | gpg --dearmor -o /usr/share/keyrings/nodesource.gpg; then
      handle_error "$?" "Failed to download and import the NodeSource signing key"
    fi
}

# Function to configure the Repo
configure_repo() {
    local node_version=$1

    arch=$(dpkg --print-architecture)
    echo "deb [arch=$arch signed-by=/usr/share/keyrings/nodesource.gpg] https://deb.nodesource.com/node_$node_version nodistro main" | tee /etc/apt/sources.list.d/nodesource.list > /dev/null

    # Run 'apt-get update'
    if ! apt-get update -y; then
        handle_error "$?" "Failed to run 'apt-get update'"
    else
        log "Repository configured successfully."
        log "To install Node.js, run: apt-get install nodejs -y" "info"
        log "You can use N|solid Runtime as a node.js alternative" "info"
        log "To install N|solid Runtime, run: apt-get install nsolid -y \\n" "success"
    fi
}

# Define Node.js version
NODE_VERSION="${version}"

# Check OS
check_os

# Main execution
install_pre_reqs || handle_error $? "Failed installing pre-requisites"
configure_repo "$NODE_VERSION" || handle_error $? "Failed configuring repository"
`;
}

/** get.docker.com (abbreviated). */
export const GET_DOCKER = `#!/bin/sh
# lab:get-docker
set -e
# Docker Engine for Linux installation script.
#
# This script is intended as a convenient way to configure docker's package
# repositories and to install Docker Engine, This script is not recommended
# for production environments. Before running this script, make yourself familiar
# with potential risks and limitations, and refer to the installation manual
# at https://docs.docker.com/engine/install/ for alternative installation methods.
#
# The script:
#
# - Requires \`root\` or \`sudo\` privileges to run.
# - Attempts to detect your Linux distribution and version and configure your
#   package management system for you.
# - Doesn't allow you to customize most installation parameters.
# - Installs dependencies and recommendations without asking for confirmation.
# - Installs the latest stable release (by default) of Docker CLI, Docker Engine,
#   Docker Buildx, Docker Compose, containerd, and runc. When using this script
#   to provision a machine, this may result in unexpected major version upgrades
#   of these packages. Always test upgrades in a test environment before
#   deploying to your production systems.
# - Isn't designed to upgrade an existing Docker installation. When using the
#   script to update an existing installation, dependencies may not be updated
#   to the expected version, resulting in outdated versions.
#
# Usage
# ==============================================================================
#
# To install the latest stable versions of Docker CLI, Docker Engine, and their
# dependencies:
#
# 1. download the script
#
#   $ curl -fsSL https://get.docker.com -o install-docker.sh
#
# 2. verify the script's content
#
#   $ cat install-docker.sh
#
# 3. run the script with --dry-run to verify the steps it executes
#
#   $ sh install-docker.sh --dry-run
#
# 4. run the script either as root, or using sudo to perform the installation.
#
#   $ sudo sh install-docker.sh
#
# ==============================================================================

SCRIPT_COMMIT_SHA="4c94a56999e10efcf48c5b8e3f6b1d6d6cd5d3fa"

# [lab] the rest of the script (distribution detection, repository setup and
# package installation) is simulated by the lab.
`;

const PGP = (who: string) => `-----BEGIN PGP PUBLIC KEY BLOCK-----

mQINBFit2ioBEADhWpZ8/wvZ6hUTiXOwQHXMAlaFHcPH9hAtr4F1y2+OYdbtMuth
lqqwp028AqyY+PRfVMtSYMbjuQuu5byyKR01BbqYhuS3jtqQmljZ/bJvXqnmiVXh
[lab] ${who} signing key (placeholder)
=0YYh
-----END PGP PUBLIC KEY BLOCK-----
`;

/** NodeSource versions the setup URL names (lts/current as of the lab's package snapshot). */
export function nodesourceMajorOf(path: string): { version: string; major: number } | null {
  const m = /^\/setup_(\d+|lts|current)\.x\/?$/.exec(path.split('?')[0]);
  if (!m) return null;
  const major = m[1] === 'lts' ? 22 : m[1] === 'current' ? 23 : +m[1];
  if (major < 16 || major > 24) return null;
  return { version: `${m[1]}.x`, major };
}

const SITES: Record<string, Site> = {
  'example.com': { ip: '93.184.215.14', answer: (_r, m) => resp(m, 200, 'text/html', EXAMPLE, { 'Cache-Control': 'max-age=3189', 'Last-Modified': 'Thu, 17 Oct 2019 07:18:26 GMT' }) },
  'ifconfig.me': { ip: '34.160.111.145', answer: (_r, m) => resp(m, 200, 'text/plain; charset=utf-8', SERVER_IP) },
  'icanhazip.com': { ip: '104.16.184.241', answer: (_r, m) => resp(m, 200, 'text/plain', `${SERVER_IP}\n`, {}, 'cloudflare') },
  'api.ipify.org': { ip: '104.26.12.205', answer: (_r, m) => resp(m, 200, 'text/plain', SERVER_IP) },
  'github.com': {
    ip: '140.82.121.4',
    answer: (r, m) => r.scheme === 'http'
      ? resp(m, 301, 'text/html', '', { Location: `https://github.com${r.path}` })
      : resp(m, 200, 'text/html; charset=utf-8', GITHUB, {}, 'GitHub.com'),
  },
  'deb.nodesource.com': {
    ip: '104.22.4.229',
    answer: (r, m) => {
      const v = nodesourceMajorOf(r.path);
      if (!v) return resp(m, 404, 'text/html', '<html><body><h1>404 Not Found</h1></body></html>\n', {}, 'cloudflare');
      return resp(m, 200, 'application/x-sh', nodesourceScript(v.version, v.major), {}, 'cloudflare');
    },
  },
  'get.docker.com': { ip: '18.239.18.104', answer: (_r, m) => resp(m, 200, 'text/plain', GET_DOCKER) },
  'download.docker.com': {
    ip: '18.239.36.79',
    answer: (r, m) => (r.path.split('?')[0].endsWith('/gpg')
      ? resp(m, 200, 'binary/octet-stream', PGP('Docker Release (CE deb)'))
      : resp(m, 404, 'text/html', '<html><body><h1>404 Not Found</h1></body></html>\n')),
  },
};

/** The site for a host name, 'unavailable' for hosts a later lab version will serve, else null. */
export function externalSite(host: string): Site | 'unavailable' | null {
  const h = host.toLowerCase();
  if (h === 'raw.githubusercontent.com') return 'unavailable';
  return SITES[h] ?? SITES[h.replace(/^www\./, '')] ?? null;
}

/** IP of a known site (ping, dig). */
export function externalIp(host: string): string | null {
  const s = externalSite(host);
  return s && s !== 'unavailable' ? s.ip : null;
}
