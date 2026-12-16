# The command of a kns toolbox pod (`debug::TOOLBOX_SETUP`), run as `sh -c <this> kns-toolbox
# <seconds> <zsh> <tools> <claude> <kubectl>` (each 0|1). It writes the shell launcher, installs what
# was asked with the image's package manager (kubectl and Claude Code from their own downloads),
# writes Claude Code's settings and a CLAUDE.md about the pod, marks the setup done and sleeps for
# the pod's lifetime. Every step may fail (no root, no egress): the launcher then falls back to
# bash or sh. POSIX sh: the images differ (dash, busybox ash, bash). The pod's env gives KNS_POD,
# KNS_NAMESPACE, KNS_CONTEXT, KNS_IMAGE, KNS_EXPIRES, KNS_ACCESS and KNS_CLAUDE_MODE.
mkdir -p /kns
cat > /kns/shell <<'KNS'
#!/bin/sh
export TERM="${TERM:-xterm-256color}"
export PATH="${HOME:-/root}/.local/bin:$PATH"
if [ ! -e /kns/ready ]; then
  echo "kns: setting up this toolbox (first start only)..."
  tail -n +1 -f /kns/setup.log 2>/dev/null &
  t=$!
  while [ ! -e /kns/ready ]; do sleep 1; done
  kill "$t" 2>/dev/null
  echo
fi
if command -v claude >/dev/null 2>&1 && [ -z "${KNS_API_KEY_FILE:-}" ] && [ ! -e "${HOME:-/root}/.claude/.credentials.json" ]; then
  echo "kns: Claude Code is installed: run claude (it shows a login link the first time)."
  echo "     ~/.claude/CLAUDE.md tells it what this pod may reach."
fi
if command -v zsh >/dev/null 2>&1 && [ -f "${HOME:-/root}/.zshrc" ]; then exec zsh; fi
if command -v bash >/dev/null 2>&1; then exec bash; fi
exec sh
KNS
chmod 755 /kns/shell

want_zsh="${2:-1}"
want_tools="${3:-1}"
want_claude="${4:-0}"
want_kubectl="${5:-0}"

# The package manager, and the names of zsh and the tools in it. One list per family; a name a
# release does not have makes the whole install fail, so then each package is tried on its own.
pm=""
base=""
tools=""
# what the downloads of kubectl and Claude Code need (and Claude Code's own needs on musl)
fetch="curl ca-certificates"
# bubblewrap and socat: Claude Code's sandbox on Linux
claude_needs="bash bubblewrap socat"
if command -v apt-get >/dev/null 2>&1; then
  pm=apt
  base="zsh git ca-certificates"
  tools="curl wget dnsutils iputils-ping netcat-openbsd traceroute tcpdump nmap jq vim-tiny less htop procps psmisc iproute2 net-tools openssl telnet postgresql-client default-mysql-client redis-tools unzip file tmux"
elif command -v apk >/dev/null 2>&1; then
  pm=apk
  base="zsh git ca-certificates"
  claude_needs="bash libgcc libstdc++ ripgrep bubblewrap socat"
  tools="curl wget bind-tools iputils netcat-openbsd traceroute tcpdump nmap jq vim less htop procps psmisc iproute2 net-tools openssl busybox-extras postgresql-client mysql-client redis unzip file tmux"
elif command -v dnf >/dev/null 2>&1 || command -v microdnf >/dev/null 2>&1 || command -v yum >/dev/null 2>&1; then
  if command -v dnf >/dev/null 2>&1; then pm=dnf; elif command -v microdnf >/dev/null 2>&1; then pm=microdnf; else pm=yum; fi
  base="zsh git-core ca-certificates"
  tools="curl wget bind-utils iputils nmap-ncat traceroute tcpdump nmap jq vim-minimal less htop procps-ng psmisc iproute net-tools openssl telnet postgresql mariadb valkey unzip file tmux"
elif command -v zypper >/dev/null 2>&1; then
  pm=zypper
  base="zsh git-core ca-certificates"
  tools="curl wget bind-utils iputils netcat-openbsd traceroute tcpdump nmap jq vim less htop procps psmisc iproute2 net-tools openssl telnet postgresql mariadb-client redis unzip file tmux"
elif command -v pacman >/dev/null 2>&1; then
  pm=pacman
  base="zsh git"
  tools="curl wget bind iputils openbsd-netcat traceroute tcpdump nmap jq vim less htop procps-ng psmisc iproute2 net-tools openssl inetutils postgresql mariadb-clients valkey unzip file tmux"
fi

pkg() {
  case "$pm" in
    apt) DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold "$@" ;;
    apk) apk add --no-cache "$@" ;;
    dnf|yum) "$pm" install -y "$@" ;;
    microdnf) microdnf install -y "$@" ;;
    zypper) zypper -n install --no-recommends "$@" ;;
    pacman) pacman -S --noconfirm --needed "$@" ;;
    *) return 1 ;;
  esac
}

install_all() {
  [ -n "$*" ] || return 0
  pkg "$@" && return 0
  echo "kns: installing one by one"
  for p in "$@"; do pkg "$p" || echo "kns: $p is not available here"; done
}

(
  want=""
  [ "$want_zsh" = 1 ] && want="$base"
  [ "$want_tools" = 1 ] && want="$want $tools"
  { [ "$want_kubectl" = 1 ] || [ "$want_claude" = 1 ]; } && want="$want $fetch"
  [ "$want_claude" = 1 ] && want="$want $claude_needs"
  if [ -n "$want" ]; then
    if [ -z "$pm" ]; then
      echo "kns: no package manager found: nothing installed"
    else
      case "$pm" in
        apt) DEBIAN_FRONTEND=noninteractive apt-get update ;;
        pacman) pacman -Sy --noconfirm ;;
      esac
      # shellcheck disable=SC2086
      install_all $want
    fi
  fi

  home="${HOME:-/root}"
  omz="$home/.oh-my-zsh"
  if [ "$want_zsh" = 1 ] && command -v zsh >/dev/null 2>&1 && command -v git >/dev/null 2>&1 && [ ! -d "$omz" ]; then
    git clone --depth 1 https://github.com/ohmyzsh/ohmyzsh.git "$omz" && {
      custom="$omz/custom"
      plugins="git"
      for p in zsh-autosuggestions zsh-syntax-highlighting; do
        git clone --depth 1 "https://github.com/zsh-users/$p.git" "$custom/plugins/$p" && plugins="$plugins $p"
      done
      mkdir -p "$custom/themes"
      cat > "$custom/themes/kns.zsh-theme" <<'THEME'
# kns toolbox: namespace/pod, directory, git branch, and the last exit status in the arrow.
PROMPT='%F{cyan}${KNS_NAMESPACE:-k8s}%f/%F{magenta}%m%f %F{blue}%~%f $(git_prompt_info)
%(?.%F{green}.%F{red})❯%f '
RPROMPT='%(?..%F{red}%?%f )%F{242}%*%f'
ZSH_THEME_GIT_PROMPT_PREFIX="%F{yellow}"
ZSH_THEME_GIT_PROMPT_SUFFIX="%f "
ZSH_THEME_GIT_PROMPT_DIRTY="*"
ZSH_THEME_GIT_PROMPT_CLEAN=""
THEME
      {
        echo "zstyle ':omz:update' mode disabled"
        sed -e 's/^ZSH_THEME=.*/ZSH_THEME="kns"/' -e "s/^plugins=(.*/plugins=($plugins)/" "$omz/templates/zshrc.zsh-template"
        echo 'alias ll="ls -lah"'
      } > "$home/.zshrc"
    }
  fi

  # kubectl: the cluster's own version when it says, else the current stable release
  if [ "$want_kubectl" = 1 ] && ! command -v kubectl >/dev/null 2>&1; then
    case "$(uname -m)" in
      x86_64|amd64) arch=amd64 ;;
      aarch64|arm64) arch=arm64 ;;
      *) arch="" ;;
    esac
    sa=/var/run/secrets/kubernetes.io/serviceaccount
    v=$(curl -fsS --cacert "$sa/ca.crt" -H "Authorization: Bearer $(cat "$sa/token" 2>/dev/null)" https://kubernetes.default.svc/version 2>/dev/null |
      sed -n 's/.*"gitVersion": *"\(v[0-9]*\.[0-9]*\.[0-9]*\).*/\1/p')
    [ -n "$v" ] || v=$(curl -fsSL https://dl.k8s.io/release/stable.txt)
    if [ -n "$arch" ] && [ -n "$v" ]; then
      echo "kns: kubectl $v"
      curl -fsSLo /usr/local/bin/kubectl "https://dl.k8s.io/release/$v/bin/linux/$arch/kubectl" && chmod 755 /usr/local/bin/kubectl
    fi
  fi

  # Claude Code: the native installer (into ~/.local/bin), its settings and a CLAUDE.md
  if [ "$want_claude" = 1 ]; then
    if ! command -v claude >/dev/null 2>&1 && [ ! -x "$home/.local/bin/claude" ]; then
      if command -v bash >/dev/null 2>&1 && command -v curl >/dev/null 2>&1; then
        curl -fsSL https://claude.ai/install.sh | HOME="$home" bash
      else
        echo "kns: Claude Code needs bash and curl, which could not be installed"
      fi
    fi
    mkdir -p "$home/.claude"
    mode="${KNS_CLAUDE_MODE:-default}"

    # Claude Code's sandbox (bubblewrap): can this pod start it? Many clusters' seccomp profiles
    # refuse the user namespaces it needs; then it is off and CLAUDE.md says so.
    sandbox=false
    weak=false
    if command -v bwrap >/dev/null 2>&1 && command -v socat >/dev/null 2>&1; then
      if bwrap --ro-bind / / --dev /dev --proc /proc --unshare-all true 2>/dev/null; then
        sandbox=true
      elif bwrap --ro-bind / / --dev /dev --bind /proc /proc --unshare-all true 2>/dev/null; then
        sandbox=true
        weak=true
      fi
    fi
    echo "kns: Claude Code sandbox: $sandbox (weaker nested: $weak)"
    bypass=false
    [ "$mode" = bypassPermissions ] && bypass=true
    unsandboxed=true
    [ "$bypass" = true ] && unsandboxed=false
    env_block=""
    [ "$pm" = apk ] && env_block='"env": { "USE_BUILTIN_RIPGREP": "0" },'
    # the API key from Settings -> Toolbox, if it was given: a mounted Secret Claude Code reads
    # itself; nothing it runs may read the file
    key_block=""
    key_deny=""
    key_fs=""
    if [ -n "${KNS_API_KEY_FILE:-}" ] && [ -f "$KNS_API_KEY_FILE" ]; then
      key_block="\"apiKeyHelper\": \"cat $KNS_API_KEY_FILE\","
      key_deny=", \"Read(/$(dirname "$KNS_API_KEY_FILE")/**)\""
      key_fs=", \"$(dirname "$KNS_API_KEY_FILE")\""
    fi

    # Everything that works against the cluster runs outside the sandbox and without a prompt:
    # the sandbox proxy would break dig, nc, psql, redis-cli and Service short names. The cluster
    # access of the pod's ServiceAccount is the boundary for kubectl; its writes still ask.
    cluster_tools="kubectl curl wget dig nslookup host ping nc traceroute tcpdump nmap psql mysql redis-cli valkey-cli openssl telnet ss ip netstat jq"
    excluded=""
    allow=""
    for t in $cluster_tools; do
      excluded="$excluded\"$t *\", "
      allow="$allow\"Bash($t *)\", "
    done
    ask=""
    for v in apply create delete edit patch replace scale rollout set label annotate exec cp port-forward run expose autoscale drain cordon uncordon taint debug; do
      ask="$ask\"Bash(kubectl $v *)\", \"Bash(kubectl * $v *)\", "
    done

    cat > "$home/.claude/settings.json" <<JSON
{
  $env_block
  $key_block
  "permissions": {
    "defaultMode": "$mode",
    "allow": [${allow%, }],
    "ask": [${ask%, }],
    "deny": ["Read(//var/run/secrets/**)"$key_deny]
  },
  "sandbox": {
    "enabled": $sandbox,
    "failIfUnavailable": $sandbox,
    "enableWeakerNestedSandbox": $weak,
    "autoAllowBashIfSandboxed": true,
    "allowUnsandboxedCommands": $unsandboxed,
    "excludedCommands": [${excluded%, }],
    "network": {
      "allowedDomains": ["*.cluster.local", "*.svc", "kubernetes.default", "github.com", "*.github.com", "*.githubusercontent.com", "pypi.org", "files.pythonhosted.org", "registry.npmjs.org"],
      "strictAllowlist": $bypass
    },
    "filesystem": {
      "denyRead": ["/var/run/secrets"$key_fs]
    }
  }
}
JSON
    if [ "$sandbox" = true ]; then
      sandbox_text="On (bubblewrap$( [ "$weak" = true ] && echo ', the weaker nested variant: this pod shares /proc with it')). Commands other than the cluster tools below run sandboxed without a prompt: writes only under the working directory, no reading of \`/var/run/secrets\` (the service account token), network only to \`*.cluster.local\`, \`*.svc\`, GitHub, PyPI and npm$( [ "$bypass" = true ] && echo '; other hosts are refused, and a failed command is not retried outside the sandbox')."
    else
      sandbox_text="Not available in this pod (the cluster's seccomp profile or kernel does not allow the user namespaces bubblewrap needs), so it is off: commands run without the sandbox. The cluster access above and the permission rules below still apply."
    fi

    ns="${KNS_NAMESPACE:-?}"
    case "${KNS_ACCESS:-none}" in
      readNamespace)
        access="Read-only in namespace \`$ns\`: the built-in \`view\` ClusterRole, bound in this namespace only. get/list/watch on pods (and their logs), Services, ConfigMaps, workloads, Jobs, Ingresses, events and the like. Never Secrets, never RBAC, nothing outside \`$ns\`. Writes are refused by the API server." ;;
      readCluster)
        access="Read-only in every namespace: the built-in \`view\` ClusterRole bound cluster-wide. get/list/watch on namespaced objects (pods and their logs, Services, ConfigMaps, workloads, events ...) in all namespaces. Never Secrets, never RBAC; cluster-scoped objects such as nodes are not part of \`view\`. Writes are refused by the API server." ;;
      writeNamespace)
        access="Read and write in namespace \`$ns\`: \`view\` for reading, plus create/update/patch/delete on pods (exec, port-forward), Services, Endpoints, ConfigMaps, PVCs, Deployments, StatefulSets, DaemonSets, ReplicaSets, Jobs, CronJobs, Ingresses, NetworkPolicies, HPAs and PodDisruptionBudgets. No Secrets, no RBAC, no ServiceAccounts, nothing outside \`$ns\`. A pod you create could still mount a Secret of this namespace: do not. This is a real cluster: say what you will change and wait for the user's yes before every write." ;;
      *)
        access="None. No service account token is mounted and the Kubernetes API will not answer you. Reach the cluster only over the network." ;;
    esac
    if command -v kubectl >/dev/null 2>&1; then
      access="$access

\`kubectl\` uses the pod's own service account (in-cluster config, default namespace \`$ns\`): no --context, no kubeconfig. \`kubectl auth can-i --list\` shows exactly what is allowed."
    fi
    have=""
    missing=""
    for c in kubectl curl wget dig nslookup host ping nc traceroute tcpdump nmap jq vim vi less htop ps killall ip ss netstat openssl telnet psql mysql redis-cli valkey-cli unzip file tmux git zsh bash; do
      if command -v "$c" >/dev/null 2>&1; then
        have="$have \`$c\`"
      elif [ "$c" = valkey-cli ] && command -v redis-cli >/dev/null 2>&1; then :
      elif [ "$c" = redis-cli ] && command -v valkey-cli >/dev/null 2>&1; then :
      else missing="$missing $c"; fi
    done
    cat > "$home/.claude/CLAUDE.md" <<MD
# kns toolbox

You run inside a Kubernetes pod that kns (a desktop Kubernetes app) started for debugging from inside the cluster. You are not on the user's machine and not in the application's pod.

- Pod: \`${KNS_POD:-?}\` in namespace \`$ns\` (the user's kubeconfig context: \`${KNS_CONTEXT:-?}\`)
- Image: \`${KNS_IMAGE:-?}\`, running as $(id -un 2>/dev/null || echo root)
- The pod ends at ${KNS_EXPIRES:-the end of its lifetime} and is deleted with everything in it: no volume, no git remote, nothing is kept. Put what matters in your answer or in a file the user copies out.
- Claude Code mode: ${KNS_CLAUDE_MODE:-default}
- Signed in with $( [ -n "$key_block" ] && echo "the user's Anthropic API key, from a Secret in \`$ns\` that goes with the pod. Never read, print or copy it: the file is denied to you and to sandboxed commands." || echo "the login the user did in this pod (it ends with the pod).")

## Kubernetes access

$access

## Network

The same network as any pod in \`$ns\`: Services by name (\`api\`, \`api.other-ns\`, \`api.other-ns.svc.cluster.local\`), pod IPs, and whatever egress the cluster allows. The pod has the label \`kns.dev/toolbox=true\`, not an application's labels, so a NetworkPolicy that only lets certain apps in may block it where it would not block the app. The app's env, files and credentials are not here.

## Sandbox and permission rules (~/.claude/settings.json)

Sandbox: $sandbox_text

The cluster tools run outside the sandbox and need no prompt, so everything that works against the cluster works: \`$(echo "$cluster_tools" | sed 's/ /`, `/g')\`. kubectl changes (apply, create, delete, edit, patch, replace, scale, rollout, set, label, annotate, exec, cp, port-forward, run, expose, drain, cordon, taint, debug) always ask the user first, in every mode. Reading \`/var/run/secrets\` with the Read tool is denied.

## Installed commands

$have

Not installed:${missing:- nothing from the usual list}. The package manager is \`${pm:-none}\`; installing more works only as root and with egress.

## Ground rules

- Prefer reading. Explain what you found with the evidence (command and output).
- Never print Secret values, tokens or passwords, also not ones you find in env or files.
- Ask before any change to the cluster or to data in a database, even where the access above allows it.
MD
  fi
) > /kns/setup.log 2>&1
touch /kns/ready
exec sleep "$1"
