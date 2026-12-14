#!/usr/bin/env bash
# Install and register the dashboard's per-user macOS LaunchAgent.
set -euo pipefail

say() { printf 'configure-auto-start: %s\n' "$*" >&2; }
die() { say "$*"; exit 1; }

port_in_use() {
  if lsof -nP -iTCP:4747 -sTCP:LISTEN >/dev/null; then
    return 0
  elif (( $? != 1 )); then
    die "Could not check TCP port 4747."
  fi
  return 1
}

[[ $OSTYPE == darwin* ]] || die "This target requires macOS."
[[ ${HOME:-} == /* ]] || die "HOME must be an absolute path."
label=local.opencode-dashboard
agent_dir="$HOME/Library/LaunchAgents"
plist="$agent_dir/$label.plist"
had_plist=0
if [[ -e $plist || -L $plist ]]; then
  had_plist=1
  if [[ ! -t 0 || ! -t 2 ]]; then
    say "Existing plist left unchanged; run from a terminal to replace it."
    exit 0
  fi
  printf 'Replace %s and reload the agent if necessary? Type yes [no]: ' "$plist" >&2
  if ! IFS= read -r answer || [[ $answer != yes ]]; then
    say "No changes made."
    exit 0
  fi
  [[ -f $plist && ! -L $plist ]] || die "Refusing to replace a symlink or non-regular plist."
fi

[[ -t 0 && -t 2 ]] || die "Run from a terminal to choose a startup mode; no changes made."
while :; do
  printf 'Enable permission approvals at startup? [y/n] ' >&2
  if ! IFS= read -r answer || [[ $answer != *[![:space:]]* ]]; then
    die "No startup mode selected; no changes made."
  fi
  case $answer in
    [yY]) permission_replies=1; break ;;
    [nN]) permission_replies=0; break ;;
    *) say "Please enter y or n." ;;
  esac
done

project_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
[[ -f "$project_dir/src/standalone.ts" ]] || die "Dashboard entry point is missing."
[[ -f "$project_dir/dist/web/index.html" ]] || die "Run make install and make build first."
[[ -z ${XDG_STATE_HOME:-} || $XDG_STATE_HOME == /* ]] || die "XDG_STATE_HOME must be absolute."

# launchd does not run the NVM shell setup. Save the actual executable path.
node=${NODE_BIN:-"${NVM_DIR:-$HOME/.nvm}/versions/node/v22.20.0/bin/node"}
if [[ -z ${NODE_BIN:-} && ! -x $node ]]; then
  node=$(command -v node) || die "Node not found; set NODE_BIN to its absolute executable path."
fi
[[ $node == /* && -f $node && -x $node ]] || die "Set NODE_BIN to an absolute Node executable path."
if ! node_path=$(NODE_OPTIONS= "$node" --experimental-strip-types -e '
  const [major, minor] = process.versions.node.split(".").map(Number);
  if (major < 22 || (major === 22 && minor < 18)) process.exit(1);
  process.stdout.write(process.execPath);
'); then
  die "Node 22.18+ with --experimental-strip-types is required: $node"
fi
[[ $node_path == /* && -f $node_path && -x $node_path ]] || die "Could not resolve the Node executable."

uid=$(id -u)
domain="gui/$uid"
service="$domain/$label"
launchctl print "$domain" >/dev/null 2>&1 || die "No accessible $domain launchd session; log in to macOS first."
was_loaded=0
if launchctl print "$service" >/dev/null 2>&1; then
  was_loaded=1
  (( had_plist )) || die "$service is already loaded without $plist; refusing to replace it without a backup."
elif port_in_use; then
  die "TCP port 4747 already has a listener. Free the port before retrying; nothing was stopped."
fi

umask 077
mkdir -p "$agent_dir"
stage=$(mktemp -d "$agent_dir/.$label.XXXXXX")
candidate="$stage/new.plist"
backup="$stage/previous.plist"
unloading=0
installing=0
activating=0
complete=0

cleanup() {
  trap '' HUP INT TERM
  if (( ! complete )); then
    if (( activating )) && launchctl print "$service" >/dev/null 2>&1; then
      launchctl bootout "$service" || say "Could not unload the replacement; check $service manually."
    fi
    # A missing candidate after the rename attempt means it was installed.
    if (( installing )) && [[ ! -e $candidate ]]; then
      if (( had_plist )); then
        if ! mv -f "$backup" "$plist"; then
          say "Could not restore $plist; backup retained at $backup."
          return
        fi
        say "Restored the previous plist."
      else
        rm -f "$plist" || say "Could not remove the new plist at $plist."
      fi
    fi
    if (( unloading )) && ! launchctl print "$service" >/dev/null 2>&1; then
      if launchctl bootstrap "$domain" "$plist"; then
        say "Reloaded the previous agent."
      else
        say "Could not reload the previous agent; its plist is at $plist."
      fi
    fi
  fi
  rm -f "$candidate" "$backup"
  rmdir "$stage"
}
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

plutil -create xml1 "$candidate"
plutil -insert Label -string "$label" "$candidate"
plutil -insert WorkingDirectory -string "$project_dir/" "$candidate"
plutil -insert ProgramArguments -array "$candidate"
plutil -insert ProgramArguments.0 -string "$node_path" "$candidate"
plutil -insert ProgramArguments.1 -string --experimental-strip-types "$candidate"
plutil -insert ProgramArguments.2 -string "$project_dir/src/standalone.ts" "$candidate"
plutil -insert RunAtLoad -bool YES "$candidate"
if (( permission_replies )) || [[ -n ${XDG_STATE_HOME:-} ]]; then
  plutil -insert EnvironmentVariables -dictionary "$candidate"
fi
if (( permission_replies )); then
  plutil -insert EnvironmentVariables.DASHBOARD_PERMISSION_REPLIES -string 1 "$candidate"
fi
if [[ -n ${XDG_STATE_HOME:-} ]]; then
  plutil -insert EnvironmentVariables.XDG_STATE_HOME -string "$XDG_STATE_HOME" "$candidate"
fi
plutil -lint -s "$candidate" || die "Generated plist failed validation."

if (( had_plist )); then
  cp -p "$plist" "$backup" || die "Could not back up $plist."
elif [[ -e $plist || -L $plist ]]; then
  die "A plist appeared during setup; rerun to confirm replacing it."
fi
if (( was_loaded )); then
  unloading=1
  launchctl bootout "$service" || die "Could not unload the previous agent."
  # The previous process may still be shutting down after bootout returns.
  waits=0
  while port_in_use; do
    (( waits < 5 )) || die "TCP port 4747 stayed occupied after unloading; no other listener was stopped."
    waits=$((waits + 1))
    sleep 1
  done
fi
installing=1
mv -f "$candidate" "$plist" || die "Could not install $plist."
activating=1
launchctl bootstrap "$domain" "$plist" || die "Could not bootstrap the dashboard agent."
complete=1
say "Registered $service with RunAtLoad. Verify startup at http://127.0.0.1:4747/login."
