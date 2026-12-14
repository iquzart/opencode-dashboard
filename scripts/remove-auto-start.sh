#!/usr/bin/env bash
# Remove only the dashboard's per-user macOS LaunchAgent.
set -euo pipefail

say() { printf 'remove-auto-start: %s\n' "$*" >&2; }
die() { say "$*"; exit 1; }

[[ $OSTYPE == darwin* ]] || die "This target requires macOS."
[[ ${HOME:-} == /* && -d $HOME && -x $HOME ]] || die "HOME must be an accessible absolute directory."
uid=$(id -u)
[[ $uid != 0 ]] || die "Run as the logged-in user, not with sudo."
label=local.opencode-dashboard
domain="gui/$uid"
service="$domain/$label"
library="$HOME/Library"
agent_dir="$library/LaunchAgents"
plist="$agent_dir/$label.plist"

for dir in "$library" "$agent_dir"; do
  if [[ -L $dir || ( -e $dir && ( ! -d $dir || ! -x $dir ) ) ]]; then
    die "Refusing to use a symlink or inaccessible directory: $dir"
  fi
done
had_plist=0
if [[ -e $plist || -L $plist ]]; then
  [[ -f $plist && -r $plist && ! -L $plist ]] || die "Refusing to remove a symlink, unreadable, or non-regular plist: $plist"
  plist_label=$(plutil -extract Label raw -expect string -o - "$plist" 2>/dev/null) ||
    die "Could not read the LaunchAgent label from $plist."
  [[ $plist_label == "$label" ]] || die "Refusing to remove a plist with an unexpected label: $plist"
  had_plist=1
fi

launchctl print "$domain" >/dev/null 2>&1 ||
  die "Cannot access $domain; run from a logged-in macOS session. Nothing was removed."
# Keep only stderr: the service's normal print output can contain environment variables.
if detail=$(LC_ALL=C launchctl print "$service" 2>&1 >/dev/null); then
  launchctl bootout "$service" || die "Could not unload $service; no plist was removed."
  say "Unloaded $service."
elif [[ $detail == *"Could not find service \"$label\""* ]]; then
  say "$service is already unloaded."
else
  die "Could not determine whether $service is loaded; no plist was removed."
fi

if (( had_plist )); then
  rm -f -- "$plist" || die "Could not remove $plist. The job is unloaded, but the plist may load it again at login."
  say "Removed $plist."
else
  say "No dashboard LaunchAgent plist to remove."
fi
