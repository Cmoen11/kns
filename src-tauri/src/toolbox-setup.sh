# The command of a kns toolbox pod (`debug::TOOLBOX_SETUP`), run as `sh -c <this> kns-toolbox
# <seconds> <zsh 0|1> <tools 0|1>`. It writes the shell launcher, installs what was asked with the
# image's package manager, marks the setup done and sleeps for the pod's lifetime. Every step may
# fail (no root, no egress): the launcher then falls back to bash or sh. POSIX sh: the images
# differ (dash, busybox ash, bash).
mkdir -p /kns
cat > /kns/shell <<'KNS'
#!/bin/sh
export TERM="${TERM:-xterm-256color}"
if [ ! -e /kns/ready ]; then
  echo "kns: setting up this toolbox (first start only)..."
  tail -n +1 -f /kns/setup.log 2>/dev/null &
  t=$!
  while [ ! -e /kns/ready ]; do sleep 1; done
  kill "$t" 2>/dev/null
  echo
fi
if command -v zsh >/dev/null 2>&1 && [ -f "${HOME:-/root}/.zshrc" ]; then exec zsh; fi
if command -v bash >/dev/null 2>&1; then exec bash; fi
exec sh
KNS
chmod 755 /kns/shell

want_zsh="${2:-1}"
want_tools="${3:-1}"

# The package manager, and the names of zsh and the tools in it. One list per family; a name a
# release does not have makes the whole install fail, so then each package is tried on its own.
pm=""
base=""
tools=""
if command -v apt-get >/dev/null 2>&1; then
  pm=apt
  base="zsh git ca-certificates"
  tools="curl wget dnsutils iputils-ping netcat-openbsd traceroute tcpdump nmap jq vim-tiny less htop procps psmisc iproute2 net-tools openssl telnet postgresql-client default-mysql-client redis-tools unzip file tmux"
elif command -v apk >/dev/null 2>&1; then
  pm=apk
  base="zsh git ca-certificates"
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
) > /kns/setup.log 2>&1
touch /kns/ready
exec sleep "$1"
