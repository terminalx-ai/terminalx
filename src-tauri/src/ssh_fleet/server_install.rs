//! Installing TerminalX on a server over SSH the way the installer does
//! (#2149): the signed release under `versions/<version>`, `current` pointing
//! at it, started by the user's service. One set of steps, for a server that
//! has nothing yet and for one whose copy this app put there itself.
//!
//! The app has checked the signature; the server is told the one checksum and
//! refuses everything else, also when it has no program to count it with.

use super::deploy::sh_single_quote;
use crate::serve_cli::update::SignedRelease;

/// What the steps need to know, as shell assignments. With `None` nothing
/// can be installed, and `why` says so.
pub(super) fn assignments(release: Option<&SignedRelease>, why: &str) -> String {
    let hash = |name: &str| sh_single_quote(release.and_then(|release| release.programs.get(name)).map_or("", String::as_str));
    let text = |value: Option<&str>| sh_single_quote(value.unwrap_or(""));
    format!(
        "TXS_SIGNED={}\nTXS_WHY={}\nTXS_VERSION={}\nTXS_FOLDER={}\nTXS_LINUX_X64={}\nTXS_LINUX_ARM64={}\nTXS_MACOS_ARM64={}\nTXS_SUMS={}\nTXS_SIGNATURE={}\n",
        u8::from(release.is_some()),
        sh_single_quote(&why.replace(['\n', '\r'], " ")),
        text(release.map(|release| release.version.to_string()).as_deref()),
        text(release.map(|release| release.folder_url.as_str())),
        hash("terminalx-serve-linux-x64"),
        hash("terminalx-serve-linux-arm64"),
        hash("terminalx-serve-macos-arm64"),
        text(release.map(|release| release.sums.as_str())),
        text(release.map(|release| release.signature.as_str())),
    )
}

/// The steps as shell functions. Each says on failure why, in `TXS_SAID`, and
/// leaves what was there as it was.
///
/// - `txs_not_older`: neither the data nor `current` is of a newer version.
/// - `txs_install`: the program is under `versions/`, its checksum right.
/// - `txs_make_current`: `current` names it.
/// - `txs_serving`: the processes that serve this user's data, one pid a line.
/// - `txs_opens_more`: the first address in the second list from which more
///   places reach this server than from the first; fails when there is none.
/// - `txs_as_service`: the user's service runs it, or takes over from the
///   copy that runs now.
pub(super) const STEPS: &str = r#"
TXS_SAID=""
TXS_ROOT="$HOME/.terminalx"
TXS_PLACE="$TXS_ROOT/versions/$TXS_VERSION"

txs_sha256() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then shasum -a 256 "$1" | awk '{print $1}'
  elif command -v openssl >/dev/null 2>&1; then openssl dgst -sha256 -r "$1" | awk '{print $1}'
  fi
}

txs_fetch() {
  if command -v curl >/dev/null 2>&1; then curl -fsSL --connect-timeout 8 --max-time 300 "$1" -o "$2"
  elif command -v wget >/dev/null 2>&1; then wget -q -T 60 -O "$2" "$1"
  else return 1
  fi
}

# Is version $1 older than $2? Both are three numbers.
txs_older() {
  printf '%s %s\n' "$1" "$2" | tr '.' ' ' | awk '{ for (i = 1; i <= 3; i++) { if ($i + 0 < $(i + 3) + 0) exit 0; if ($i + 0 > $(i + 3) + 0) exit 1 } exit 1 }'
}

txs_not_older() {
  TXS_THERE="$(readlink "$TXS_ROOT/current" 2>/dev/null || true)"
  if [ -e "$TXS_ROOT/current" ] && [ -z "$TXS_THERE" ]; then TXS_SAID="current_is_not_a_link"; return 1; fi
  TXS_WROTE=""
  if [ -e "$TXS_ROOT/data/written-by.json" ]; then
    TXS_WROTE="$(sed -n 's/.*"version" *: *"\([0-9]*\.[0-9]*\.[0-9]*\)".*/\1/p' "$TXS_ROOT/data/written-by.json" 2>/dev/null | head -n 1)"
    if [ -z "$TXS_WROTE" ]; then TXS_SAID="data_version_unreadable"; return 1; fi
  fi
  for txs_v in "${TXS_THERE##*/}" "$TXS_WROTE"; do
    if [ -n "$txs_v" ] && txs_older "$TXS_VERSION" "$txs_v"; then TXS_SAID="newer_there:$txs_v"; return 1; fi
  done
}

# The signed list and its signature into the folder $1, each whole or not at all.
txs_put_list() {
  printf '%s' "$TXS_SUMS" > "$1/.sums.$$" && printf '%s' "$TXS_SIGNATURE" > "$1/.sig.$$" && chmod 600 "$1/.sums.$$" "$1/.sig.$$" \
    && mv -f "$1/.sums.$$" "$1/SHA256SUMS" && mv -f "$1/.sig.$$" "$1/SHA256SUMS.sig" && return 0
  rm -f "$1/.sums.$$" "$1/.sig.$$"
  return 1
}

# $1 is the asset's name.
txs_install() {
  case "$1" in
    terminalx-serve-linux-x64) TXS_SHA="$TXS_LINUX_X64" ;;
    terminalx-serve-linux-arm64) TXS_SHA="$TXS_LINUX_ARM64" ;;
    terminalx-serve-macos-arm64) TXS_SHA="$TXS_MACOS_ARM64" ;;
    *) TXS_SHA="" ;;
  esac
  if [ -z "$TXS_SHA" ]; then TXS_SAID="not_in_the_signed_release:$1"; return 1; fi
  if [ -e "$TXS_PLACE" ]; then
    if [ "$(txs_sha256 "$TXS_PLACE/terminalx-serve" 2>/dev/null || true)" = "$TXS_SHA" ]; then
      # A running copy hands over only to one with the signed list beside it,
      # and an earlier install command left that out.
      txs_put_list "$TXS_PLACE" || { TXS_SAID="cannot_write"; return 1; }
      return 0
    fi
    # Another build of it, or one nobody can check: not replaced from here.
    TXS_SAID="another_build_there:$TXS_VERSION"; return 1
  fi
  mkdir -p "$TXS_ROOT/versions"
  TXS_NEW="$(mktemp -d "$TXS_ROOT/versions/.deploy.XXXXXX")" || { TXS_SAID="cannot_write"; return 1; }
  if ! txs_fetch "$TXS_FOLDER/$1" "$TXS_NEW/terminalx-serve"; then rm -rf "$TXS_NEW"; TXS_SAID="download_failed"; return 1; fi
  TXS_IS="$(txs_sha256 "$TXS_NEW/terminalx-serve" || true)"
  if [ -z "$TXS_IS" ]; then rm -rf "$TXS_NEW"; TXS_SAID="no_program_to_check_sha256"; return 1; fi
  if [ "$TXS_IS" != "$TXS_SHA" ]; then rm -rf "$TXS_NEW"; TXS_SAID="sha256_mismatch"; return 1; fi
  txs_put_list "$TXS_NEW" || { rm -rf "$TXS_NEW"; TXS_SAID="cannot_write"; return 1; }
  chmod 755 "$TXS_NEW" "$TXS_NEW/terminalx-serve"
  TXS_RAN="$("$TXS_NEW/terminalx-serve" --version 2>&1 </dev/null | head -n 1 || true)"
  if [ "$TXS_RAN" != "terminalx-serve $TXS_VERSION" ]; then
    rm -rf "$TXS_NEW"; TXS_SAID="binary_exec_failed:$(printf '%s' "$TXS_RAN" | cut -c 1-200)"; return 1
  fi
  # Somebody else may have been quicker: then theirs is looked at once more.
  if [ -e "$TXS_PLACE" ] || ! mv "$TXS_NEW" "$TXS_PLACE"; then rm -rf "$TXS_NEW"; TXS_SAID="install_lock_busy"; return 1; fi
}

txs_make_current() {
  txs_link="$TXS_ROOT/.current.$$"
  ln -s "versions/$TXS_VERSION" "$txs_link" || { TXS_SAID="cannot_write"; return 1; }
  # GNU says -T and the BSDs -h for "the link itself, not into its folder".
  mv -fT "$txs_link" "$TXS_ROOT/current" 2>/dev/null || mv -fh "$txs_link" "$TXS_ROOT/current" 2>/dev/null || { rm -f "$txs_link"; TXS_SAID="cannot_write"; return 1; }
}

txs_serving() {
  if [ -d /proc/self ]; then
    for txs_p in /proc/[0-9]*; do
      if tr '\0' ' ' <"$txs_p/cmdline" 2>/dev/null | grep -q -- "terminalx-serve.* --data-dir $TXS_ROOT/data "; then printf '%s\n' "${txs_p#/proc/}"; fi
    done 2>/dev/null
  else
    ps -axo pid=,command= 2>/dev/null | awk -v data=" --data-dir $TXS_ROOT/data " '$2 !~ /(^|\/)awk$/ && $0 ~ /terminalx-serve/ && index($0 " ", data) { print $1 }'
  fi
}

# Addresses as the kernel's table has them. The loopback is reached from
# nowhere else; every IPv4 address includes each one, and :: all of both.
txs_opens_more() {
  for txs_a in $2; do
    case "$txs_a" in ??????7F|00000000000000000000000001000000|0000000000000000FFFF0000??????7F) continue ;; esac
    txs_ok=""
    for txs_b in $1; do
      if [ "$txs_b" = "$txs_a" ] || [ "$txs_b" = 00000000000000000000000000000000 ]; then txs_ok=1; fi
      if [ "$txs_b" = 00000000 ] && [ "${#txs_a}" = 8 ]; then txs_ok=1; fi
    done
    if [ -z "$txs_ok" ]; then printf '%s\n' "$txs_a"; return 0; fi
  done
  return 1
}

txs_as_service() {
  if [ -z "${XDG_RUNTIME_DIR:-}" ] && [ -d "/run/user/$(id -u)" ]; then XDG_RUNTIME_DIR="/run/user/$(id -u)"; export XDG_RUNTIME_DIR; fi
  TXS_TOLD="$("$TXS_ROOT/current/terminalx-serve" service install --data-dir "$TXS_ROOT/data" 2>&1 </dev/null)" && return 0
  TXS_SAID="no_service:$(printf '%s' "$TXS_TOLD" | tail -n 1 | cut -c 1-200)"; return 1
}
"#;

/// Bring the copy this app put on a server to `release`: installed beside it,
/// made `current`, and handed over to by `service install`, which asks about
/// everything that would be cut short and otherwise changes nothing that runs.
///
/// With `stop`, a yes was given: that process, and only while it still is the
/// copy in `bin/` serving this user's data, is stopped first. If the service
/// then does not come up as it should, everything is put back as it was and
/// the old copy started again: nobody may be left with a server that is away.
///
/// The steps are one function, so that the shell has read all of it before it
/// begins, and a connection that ends does not end them half way.
pub(super) fn bring_up_script(release: &SignedRelease, asset: &str, stop: Option<u32>) -> String {
    format!(
        "#!/bin/sh\nset -u\numask 077\n{}TXS_ASSET={}\nTXS_STOP={}\n{STEPS}{BRING_UP}",
        assignments(Some(release), ""),
        sh_single_quote(asset),
        stop.map_or_else(|| "''".to_owned(), |pid| pid.to_string()),
    )
}

/// `TXU left` says what a failure left behind: `unchanged` (the new version at
/// most lies beside the old), `back` (stopped, and running again as before),
/// `stopping` (told to stop and still there), `nothingRuns`.
const BRING_UP: &str = r#"
TXS_LEFT=unchanged
TXS_RUNS=""
TXS_RUNS_START=""
TXS_OLD=""
TXS_WAS_SERVICE=""
TXS_UNIT="$HOME/.config/systemd/user/terminalx.service"

txs_fails() { printf 'TXU error %s\nTXU left %s\n' "$1" "$TXS_LEFT"; exit 0; }

# The addresses the usual port listens on, as the kernel's table has them.
txs_listens() { cat /proc/net/tcp /proc/net/tcp6 2>/dev/null | awk '$4 == "0A" && $2 ~ /:1A70$/ { print substr($2, 1, length($2) - 5) }' | sort -u; }

txs_proc_exe() { txs_pe="$(readlink "/proc/$1/exe" 2>/dev/null || true)"; printf '%s\n' "${txs_pe% (deleted)}"; }
txs_proc_start() { sed 's/.*) //' "/proc/$1/stat" 2>/dev/null | awk '{print $20}'; }
txs_proc_serves() { tr '\0' ' ' <"/proc/$1/cmdline" 2>/dev/null | grep -q -- "terminalx-serve.* --data-dir $TXS_ROOT/data "; }
txs_proc_is_service() { tr '\0' ' ' <"/proc/$1/cmdline" 2>/dev/null | grep -q -- " --service "; }

# Whether the process that ran before is still that same TerminalX runtime.
txs_same_serving() {
  [ -n "$TXS_RUNS" ] && [ -n "$TXS_RUNS_START" ] || return 1
  [ "$(txs_proc_start "$TXS_RUNS")" = "$TXS_RUNS_START" ] || return 1
  txs_proc_serves "$TXS_RUNS"
}

# Whether the copy that ran before runs still, as it was.
txs_old_runs() { txs_same_serving && [ "$(txs_proc_exe "$TXS_RUNS")" = "$TXS_OLD" ]; }

# The new program comes up on an empty folder of its own and stays up, before
# anything that runs is touched.
txs_tries() {
  txs_try="$(mktemp -d /tmp/tx-trial.XXXXXX)" || { TXS_SAID=cannot_write; return 1; }
  env -u TERMINALX_LOCAL_DESKTOP -u TERMINALX_LOCAL_APPLICATION -u TERMINALX_HOME "$TXS_PLACE/terminalx-serve" --runtime-kind local --data-dir "$txs_try/data" >"$txs_try/said" 2>&1 </dev/null &
  txs_new=$!
  n=0; txs_up=0
  while [ "$n" -lt 80 ] && [ "$txs_up" -lt 10 ] && kill -0 "$txs_new" 2>/dev/null; do
    if grep -q '"type":"ready"' "$txs_try/said"; then txs_up=$((txs_up + 1)); fi
    n=$((n + 1)); sleep 1
  done
  kill -0 "$txs_new" 2>/dev/null || txs_up=0
  kill -TERM "$txs_new" 2>/dev/null
  n=0; while kill -0 "$txs_new" 2>/dev/null && [ "$n" -lt 20 ]; do n=$((n + 1)); sleep 0.5; done
  kill -KILL "$txs_new" 2>/dev/null; wait "$txs_new" 2>/dev/null
  rm -rf "$txs_try"
  [ "$txs_up" -ge 10 ] || { TXS_SAID=does_not_run_here; return 1; }
}

txs_put_back() {
  systemctl --user disable --now terminalx.service >/dev/null 2>&1
  if [ -e "$TXS_KEEP/unit" ]; then cp "$TXS_KEEP/unit" "$TXS_UNIT"; else rm -f "$TXS_UNIT"; fi
  systemctl --user daemon-reload >/dev/null 2>&1
  if [ -n "$TXS_THERE" ]; then ln -s "$TXS_THERE" "$TXS_ROOT/.current.$$" && { mv -fT "$TXS_ROOT/.current.$$" "$TXS_ROOT/current" 2>/dev/null || mv -fh "$TXS_ROOT/.current.$$" "$TXS_ROOT/current" 2>/dev/null || rm -f "$TXS_ROOT/.current.$$"; }; else rm -f "$TXS_ROOT/current"; fi
  if txs_old_runs; then
    [ "$TXS_ENABLED" = enabled ] && systemctl --user enable terminalx.service >/dev/null 2>&1
    return 0
  fi
  [ -n "$TXS_OLD" ] || return 0
  # It had gone on as the new version, which does not do: end only that exact process.
  if txs_same_serving && kill -TERM "$TXS_RUNS" 2>/dev/null; then
    n=0; while txs_same_serving && [ "$n" -lt 40 ]; do n=$((n + 1)); sleep 0.5; done
    if txs_same_serving; then
      kill -KILL "$TXS_RUNS" 2>/dev/null
      n=0; while txs_same_serving && [ "$n" -lt 10 ]; do n=$((n + 1)); sleep 0.5; done
    fi
  fi
  TXS_RUNS=""
  TXS_RUNS_START=""
  TXS_LEFT=nothingRuns
  # The new version may have written its number beside the data already.
  TXS_WROTE="$(sed -n 's/.*"version" *: *"\([0-9.]*\)".*/\1/p' "$TXS_ROOT/data/written-by.json" 2>/dev/null | head -n 1)"
  TXS_WAS="$("$TXS_OLD" --version 2>/dev/null </dev/null | sed -n 's/^terminalx-serve //p' | head -n 1)"
  if [ "$TXS_WROTE" = "$TXS_VERSION" ] && [ -n "$TXS_WAS" ] && [ "$TXS_WAS" != "$TXS_VERSION" ]; then
    mkdir -p "$TXS_ROOT/data/run"
    printf '{"from":"%s","to":"%s"}' "$TXS_WROTE" "$TXS_WAS" > "$TXS_ROOT/data/run/go-back.json"
  fi
  # Only restart terminalx.service when TXS_OLD was itself the active service
  # running an older version, never a waiting service pointed at TXS_VERSION.
  if [ "$TXS_WAS_SERVICE" = 1 ]; then
    [ "$TXS_ENABLED" = enabled ] && systemctl --user enable terminalx.service >/dev/null 2>&1
    if systemctl --user start terminalx.service >/dev/null 2>&1; then
      n=0
      while [ "$n" -lt 40 ]; do
        if systemctl --user is-active terminalx.service >/dev/null 2>&1 && { [ -z "$TXS_LISTENED" ] || [ -n "$(txs_listens)" ]; }; then TXS_LEFT=back; return 0; fi
        n=$((n + 1)); sleep 0.5
      done
    fi
    return 0
  fi
  [ -x "$TXS_OLD" ] || return 0
  mkdir -p "$TXS_ROOT/logs" "$TXS_ROOT/run"
  TERMINALX_MACHINE_HOST_PORT=6768 nohup "$TXS_OLD" --data-dir "$TXS_ROOT/data" --log-file "$TXS_ROOT/logs/serve-6768.log" >"$TXS_ROOT/run/serve-6768.boot.log" 2>&1 </dev/null &
  txs_pid=$!
  n=0
  while [ "$n" -lt 40 ] && kill -0 "$txs_pid" 2>/dev/null; do
    if [ -n "$(txs_listens)" ]; then printf '%s\n' "$txs_pid" > "$TXS_ROOT/run/serve-6768.pid"; TXS_LEFT=back; return 0; fi
    n=$((n + 1)); sleep 0.5
  done
}

txs_bring_up() {
  trap '' HUP PIPE
  txs_not_older || txs_fails "$TXS_SAID"
  if [ -z "${XDG_RUNTIME_DIR:-}" ] && [ -d "/run/user/$(id -u)" ]; then XDG_RUNTIME_DIR="/run/user/$(id -u)"; export XDG_RUNTIME_DIR; fi
  systemctl --user list-units --no-legend >/dev/null 2>&1 || txs_fails no_service
  if [ -n "$TXS_STOP" ]; then
    TXS_OLD="$(txs_proc_exe "$TXS_STOP")"
    case "$TXS_OLD" in "$TXS_ROOT"/bin/terminalx-serve-*) ;; *) txs_fails not_the_copy_any_more ;; esac
    [ -x "$TXS_OLD" ] || txs_fails not_the_copy_any_more
    txs_proc_serves "$TXS_STOP" || txs_fails not_the_copy_any_more
    TXS_RUNS="$TXS_STOP"
    TXS_RUNS_START="$(txs_proc_start "$TXS_STOP")"
    [ -n "$TXS_RUNS_START" ] || txs_fails not_the_copy_any_more
    # The service has the usual port and no other.
    [ "$(cat "$TXS_ROOT/run/serve-6768.pid" 2>/dev/null)" = "$TXS_STOP" ] || txs_fails on_another_port
  fi
  if [ -z "$TXS_STOP" ]; then
    [ -n "$(txs_serving)" ] || { TXS_LEFT=nothingRuns; txs_fails nothing_runs; }
    # Skip a waiting --service process of the target version, and prefer a
    # legacy bin/ or non-service copy over a waiting service from an earlier try.
    txs_rank=0
    for txs_p in $(txs_serving); do
      txs_e="$(txs_proc_exe "$txs_p")"
      txs_r=0
      case "$txs_e" in
        "$TXS_ROOT"/bin/terminalx-serve-*) txs_r=3 ;;
        "$TXS_ROOT"/versions/*/terminalx-serve|"$TXS_ROOT"/data/runtime/*/terminalx-serve)
          if txs_proc_is_service "$txs_p"; then
            [ "$txs_e" = "$TXS_PLACE/terminalx-serve" ] || txs_r=1
          else
            txs_r=2
          fi
          ;;
      esac
      if [ "$txs_r" -gt "$txs_rank" ]; then
        txs_rank="$txs_r"; TXS_RUNS="$txs_p"; TXS_OLD="$txs_e"; TXS_RUNS_START="$(txs_proc_start "$txs_p")"
      fi
    done
    [ -n "$TXS_RUNS" ] && [ -n "$TXS_RUNS_START" ] || txs_fails not_the_copy_any_more
  fi
  txs_install "$TXS_ASSET" || txs_fails "$TXS_SAID"
  txs_tries || txs_fails "$TXS_SAID"

  mkdir -p "$TXS_ROOT/run"
  TXS_KEEP="$(mktemp -d "$TXS_ROOT/run/.before.XXXXXX")" || txs_fails cannot_write
  trap 'rm -rf "$TXS_KEEP"' EXIT
  [ ! -e "$TXS_UNIT" ] || cp "$TXS_UNIT" "$TXS_KEEP/unit" || txs_fails cannot_write
  TXS_ENABLED="$(systemctl --user is-enabled terminalx.service 2>/dev/null)"
  TXS_WAS_SERVICE=""
  if [ -z "$TXS_STOP" ] && [ -n "$TXS_THERE" ] && [ "${TXS_THERE##*/}" != "$TXS_VERSION" ] \
    && [ "$(systemctl --user is-active terminalx.service 2>/dev/null)" = active ] \
    && [ "$(systemctl --user show terminalx.service -p MainPID --value 2>/dev/null)" = "$TXS_RUNS" ]; then
    TXS_WAS_SERVICE=1
  fi
  TXS_LISTENED="$(txs_listens)"
  if [ -n "$TXS_STOP" ]; then
    txs_old_runs || txs_fails not_the_copy_any_more
    # An installed one that never came up would start the moment this one ends.
    systemctl --user stop terminalx.service >/dev/null 2>&1
    kill -TERM "$TXS_STOP"
    n=0
    while txs_same_serving; do
      n=$((n + 1)); if [ "$n" -gt 60 ]; then TXS_LEFT=stopping; txs_fails does_not_stop; fi
      sleep 0.5
    done
    # Stopped and gone: never signal this pid again after it may be reused.
    TXS_RUNS=""
    TXS_RUNS_START=""
  fi
  if ! txs_make_current || ! txs_as_service; then txs_put_back; txs_fails "$TXS_SAID"; fi
  if [ -n "$TXS_STOP" ]; then
    n=0
    while [ -z "$(txs_listens)" ] && [ "$n" -lt 60 ]; do n=$((n + 1)); sleep 0.5; done
    systemctl --user is-active terminalx.service >/dev/null 2>&1 && [ -n "$(txs_listens)" ] || { txs_put_back; txs_fails service_does_not_come_up; }
    # Up is not enough: it has to stay up, as the same process.
    txs_main="$(systemctl --user show terminalx.service -p MainPID --value 2>/dev/null)"
    sleep 8
    [ "$(systemctl --user show terminalx.service -p MainPID --value 2>/dev/null)" = "$txs_main" ] && [ -n "$(txs_listens)" ] || { txs_put_back; txs_fails service_does_not_stay_up; }
    # Never reachable from more places than before.
    if TXS_MORE="$(txs_opens_more "$TXS_LISTENED" "$(txs_listens)")"; then txs_put_back; txs_fails "opens_more:$TXS_MORE"; fi
  fi
  # Gone on as the new version: it has to stay up too, as the same process,
  # and never reachable from more places than before.
  if [ -z "$TXS_STOP" ] && [ -n "$TXS_RUNS" ] && ! txs_old_runs; then
    n=0
    while [ "$n" -lt 10 ] && txs_same_serving; do n=$((n + 1)); sleep 1; done
    txs_same_serving && { [ -z "$TXS_LISTENED" ] || [ -n "$(txs_listens)" ]; } || { txs_put_back; txs_fails service_does_not_stay_up; }
    if TXS_MORE="$(txs_opens_more "$TXS_LISTENED" "$(txs_listens)")"; then txs_put_back; txs_fails "opens_more:$TXS_MORE"; fi
  fi
  # Not stopped and not handed over: something on it would be cut short. The
  # service waits and takes over when the old copy ends.
  if [ -z "$TXS_STOP" ]; then
    if txs_old_runs; then
      printf 'TXU told %s\nTXU done waits\n' "$(printf '%s' "$TXS_TOLD" | tr '\n' ' ' | cut -c 1-1500)"; exit 0
    fi
    for txs_p in $(txs_serving); do
      case "$(txs_proc_exe "$txs_p")" in "$TXS_ROOT"/bin/*) printf 'TXU told %s\nTXU done waits\n' "$(printf '%s' "$TXS_TOLD" | tr '\n' ' ' | cut -c 1-1500)"; exit 0 ;; esac
    done
  fi
  # From here on it is the service's: disconnecting this app must not stop it.
  [ ! -e "$TXS_ROOT/run/serve-6768.kind" ] || printf 'external\n' > "$TXS_ROOT/run/serve-6768.kind"
  printf 'TXU told %s\nTXU done service\n' "$(printf '%s' "$TXS_TOLD" | tr '\n' ' ' | cut -c 1-1500)"
}
txs_bring_up
"#;

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;
    use std::path::Path;
    use std::process::{Command, Output};

    const PROGRAM: &str = "#!/bin/sh\n[ \"$1\" = --version ] && echo terminalx-serve 0.2.83\n";
    const ASSET: &str = "terminalx-serve-linux-x64";

    fn release(folder: &Path, program: &str) -> SignedRelease {
        std::fs::write(folder.join(ASSET), program).unwrap();
        let hash: String = ring::digest::digest(&ring::digest::SHA256, program.as_bytes()).as_ref().iter().map(|byte| format!("{byte:02x}")).collect();
        SignedRelease {
            version: semver::Version::new(0, 2, 83),
            folder_url: format!("file://{}", folder.display()),
            sums: format!("{hash}  {ASSET}\n"),
            signature: "it's a signature\n".into(),
            programs: [(ASSET.to_owned(), hash)].into(),
        }
    }

    fn run(home: &Path, release: &SignedRelease, then: &str) -> Output {
        let script = format!("set -eu\n{}{STEPS}\n{then}", assignments(Some(release), ""));
        Command::new("sh").arg("-c").arg(script).env("HOME", home).output().unwrap()
    }

    fn said(output: &Output) -> String {
        format!("{}{}", String::from_utf8_lossy(&output.stdout), String::from_utf8_lossy(&output.stderr))
    }

    const ALL: &str = "txs_not_older && txs_install terminalx-serve-linux-x64 && txs_make_current && echo done || echo \"no: $TXS_SAID\"";

    #[test]
    fn a_signed_release_lies_where_the_installer_puts_it() {
        let (home, files) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let release = release(files.path(), PROGRAM);
        // Twice: the second time it is there already.
        for _ in 0..2 {
            assert_eq!(said(&run(home.path(), &release, ALL)), "done\n");
        }
        let root = home.path().join(".terminalx");
        assert_eq!(std::fs::read_link(root.join("current")).unwrap(), Path::new("versions/0.2.83"));
        assert_eq!(std::fs::read_to_string(root.join("current/SHA256SUMS")).unwrap(), release.sums);
        assert_eq!(std::fs::read_to_string(root.join("current/SHA256SUMS.sig")).unwrap(), release.signature);
        assert_eq!(std::fs::metadata(root.join("current/terminalx-serve")).unwrap().permissions().mode() & 0o777, 0o755);
        assert_eq!(std::fs::read_dir(root.join("versions")).unwrap().count(), 1, "nothing is left over");
    }

    /// The install command of 0.2.82 put the program there without its list,
    /// and a running copy hands over to none without it.
    #[test]
    fn a_program_that_is_there_already_gets_the_list_it_lacks() {
        let (home, files) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let release = release(files.path(), PROGRAM);
        let place = home.path().join(".terminalx/versions/0.2.83");
        std::fs::create_dir_all(&place).unwrap();
        std::fs::write(place.join("terminalx-serve"), PROGRAM).unwrap();
        std::fs::set_permissions(place.join("terminalx-serve"), std::fs::Permissions::from_mode(0o755)).unwrap();
        assert_eq!(said(&run(home.path(), &release, ALL)), "done\n");
        assert_eq!(std::fs::read_to_string(place.join("SHA256SUMS")).unwrap(), release.sums);
        assert_eq!(std::fs::read_to_string(place.join("SHA256SUMS.sig")).unwrap(), release.signature);
        assert_eq!(std::fs::metadata(place.join("SHA256SUMS.sig")).unwrap().permissions().mode() & 0o777, 0o600);
        assert_eq!(std::fs::read_dir(&place).unwrap().count(), 3, "nothing is left over");
        // Another build under this number gets neither the list nor a new program.
        std::fs::remove_file(place.join("SHA256SUMS.sig")).unwrap();
        std::fs::write(place.join("terminalx-serve"), "another build").unwrap();
        assert_eq!(said(&run(home.path(), &release, ALL)), "no: another_build_there:0.2.83\n");
        assert!(!place.join("SHA256SUMS.sig").exists());
    }

    #[test]
    fn what_is_not_the_signed_program_is_never_installed() {
        let (home, files) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let release = release(files.path(), PROGRAM);
        std::fs::write(files.path().join(ASSET), "#!/bin/sh\necho terminalx-serve 0.2.83\ntouch \"$HOME/ran\"\n").unwrap();
        assert_eq!(said(&run(home.path(), &release, ALL)), "no: sha256_mismatch\n");
        // And not when the server cannot count it either.
        let blind = format!("txs_sha256() {{ :; }}\n{ALL}");
        assert_eq!(said(&run(home.path(), &release, &blind)), "no: no_program_to_check_sha256\n");
        assert_eq!(said(&run(home.path(), &release, "txs_install terminalx-serve-linux-arm64 || echo \"no: $TXS_SAID\"")), "no: not_in_the_signed_release:terminalx-serve-linux-arm64\n");
        assert!(!home.path().join("ran").exists(), "it was not even started");
        assert_eq!(std::fs::read_dir(home.path().join(".terminalx/versions")).unwrap().count(), 0);
        assert!(!home.path().join(".terminalx/current").exists());
    }

    #[test]
    fn a_server_never_goes_down_a_version() {
        let (home, files) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let release = release(files.path(), PROGRAM);
        let root = home.path().join(".terminalx");
        std::fs::create_dir_all(root.join("versions/0.2.100")).unwrap();
        std::os::unix::fs::symlink("versions/0.2.100", root.join("current")).unwrap();
        assert_eq!(said(&run(home.path(), &release, ALL)), "no: newer_there:0.2.100\n");
        std::fs::remove_file(root.join("current")).unwrap();
        std::fs::create_dir_all(root.join("data")).unwrap();
        std::fs::write(root.join("data/written-by.json"), "{\"version\":\"0.3.0\"}").unwrap();
        assert_eq!(said(&run(home.path(), &release, ALL)), "no: newer_there:0.3.0\n");
        // Nor when the data does not say.
        std::fs::write(root.join("data/written-by.json"), "half").unwrap();
        assert_eq!(said(&run(home.path(), &release, ALL)), "no: data_version_unreadable\n");
        std::fs::write(root.join("data/written-by.json"), "{\"version\":\"0.2.83\"}").unwrap();
        assert_eq!(said(&run(home.path(), &release, ALL)), "done\n");
    }

    #[test]
    fn only_a_wider_door_counts_as_opening_more() {
        let (home, files) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let release = release(files.path(), PROGRAM);
        let (all, all_v6, here, here_v6, one, other) = ("00000000", "00000000000000000000000000000000", "0100007F", "00000000000000000000000001000000", "0A00000A", "0B00000A");
        for (before, after, more) in [
            (all, here, ""), (all, one, ""), (one, here, ""), (one, here_v6, ""), (all_v6, one, ""), (all_v6, all, ""), (one, one, ""),
            (here, all, all), (one, other, other), (one, all, all), (all, all_v6, all_v6), (here_v6, all_v6, all_v6), ("", one, one),
        ] {
            let output = run(home.path(), &release, &format!("txs_opens_more '{before}' '{after}' || true"));
            assert_eq!(said(&output).trim(), more, "{before} to {after}");
        }
    }

    #[test]
    fn only_the_copy_the_app_put_there_is_stopped() {
        let (home, files) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let release = release(files.path(), PROGRAM);
        // This test's own process: neither from `bin/` nor serving the data.
        let output = Command::new("sh").arg("-c").arg(bring_up_script(&release, ASSET, Some(std::process::id()))).env("HOME", home.path()).output().unwrap();
        let said = said(&output);
        // Without a service manager it ends one question earlier.
        assert!(["TXU error not_the_copy_any_more\nTXU left unchanged\n", "TXU error no_service\nTXU left unchanged\n"].contains(&said.as_str()), "{said}");
        assert!(!home.path().join(".terminalx/current").exists());
    }

    fn run_bring_up(home: &Path, release: &SignedRelease, stop: Option<u32>, overrides: &str) -> Output {
        let definitions = BRING_UP.strip_suffix("txs_bring_up\n").expect("BRING_UP ends with txs_bring_up");
        let script = format!(
            "set -u\numask 077\n{}TXS_ASSET={}\nTXS_STOP={}\n{STEPS}{definitions}\n{overrides}\ntxs_bring_up\n",
            assignments(Some(release), ""),
            sh_single_quote(ASSET),
            stop.map_or_else(|| "''".to_owned(), |pid| pid.to_string()),
        );
        Command::new("sh").arg("-c").arg(script).env("HOME", home).output().unwrap()
    }

    fn write_executable(path: &Path, content: &str) {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).unwrap();
        }
        std::fs::write(path, content).unwrap();
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).unwrap();
    }

    #[test]
    fn trial_requires_ready_and_staying_up() {
        let (home, files) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let definitions = BRING_UP.strip_suffix("txs_bring_up\n").unwrap();
        let run_trial = |binary: &str| {
            let release = release(files.path(), binary);
            let place = home.path().join(".terminalx/versions/0.2.83");
            write_executable(&place.join("terminalx-serve"), binary);
            let script = format!(
                "set -u\n{}{STEPS}{definitions}\nsleep() {{ /bin/sleep 0.05; }}\ntxs_tries && echo ok || echo \"no:$TXS_SAID\"\n",
                assignments(Some(&release), ""),
            );
            let output = Command::new("sh").arg("-c").arg(script).env("HOME", home.path()).output().unwrap();
            String::from_utf8_lossy(&output.stdout).into_owned()
        };

        assert_eq!(run_trial("#!/bin/sh\n/bin/echo '{\"type\":\"ready\"}'\nwhile :; do /bin/sleep 1; done\n"), "ok\n");
        assert_eq!(run_trial("#!/bin/sh\n/bin/echo '{\"type\":\"ready\"}'\nexit 0\n"), "no:does_not_run_here\n");
        assert_eq!(run_trial("#!/bin/sh\nwhile :; do /bin/sleep 1; done\n"), "no:does_not_run_here\n");
    }

    #[test]
    fn handover_tracks_bin_versions_and_runtime_copies_and_waits_when_refused() {
        for (rel_old, handed_over) in [
            ("bin/terminalx-serve-0.2.82", false),
            ("versions/0.2.82/terminalx-serve", false),
            ("data/runtime/oldhash/terminalx-serve", false),
            ("bin/terminalx-serve-0.2.82", true),
            ("versions/0.2.82/terminalx-serve", true),
            ("data/runtime/oldhash/terminalx-serve", true),
        ] {
            let (home, files) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
            let release = release(files.path(), PROGRAM);
            let old_path = home.path().join(".terminalx").join(rel_old);
            write_executable(&old_path, "#!/bin/sh\n[ \"$1\" = --version ] && echo terminalx-serve 0.2.82\n");
            let overrides = format!(
                r#"
FAKE_PID=424242
printf '%s\n' "$TXS_ROOT/{rel_old}" > "$HOME/exe"
printf '100\n' > "$HOME/start"
printf '0100007F\n' > "$HOME/listens"
sleep() {{ printf 's\n' >> "$HOME/sleeps"; }}
systemctl() {{ return 0; }}
txs_tries() {{ return 0; }}
txs_serving() {{ printf '%s\n' "$FAKE_PID"; }}
txs_proc_exe() {{ [ "$1" = "$FAKE_PID" ] && cat "$HOME/exe"; }}
txs_proc_start() {{ [ "$1" = "$FAKE_PID" ] && cat "$HOME/start"; }}
txs_proc_serves() {{ [ "$1" = "$FAKE_PID" ] && [ -f "$HOME/start" ]; }}
txs_listens() {{ cat "$HOME/listens"; }}
txs_as_service() {{
  TXS_TOLD="ok"
  if [ "{handed}" = "1" ]; then printf '%s\n' "$TXS_ROOT/data/runtime/newhash/terminalx-serve" > "$HOME/exe"; fi
  return 0
}}
"#,
                handed = u8::from(handed_over),
            );
            let out = said(&run_bring_up(home.path(), &release, None, &overrides));
            if handed_over {
                assert!(out.contains("TXU done service\n"), "{rel_old}: {out}");
                let sleeps = std::fs::read_to_string(home.path().join("sleeps")).unwrap_or_default();
                assert_eq!(sleeps.lines().count(), 10, "{rel_old}: post-handover watch must run 10 steps");
            } else {
                assert!(out.contains("TXU done waits\n"), "{rel_old}: {out}");
                assert!(!home.path().join("sleeps").exists(), "{rel_old}: refused handover must not run post-handover watch");
            }
        }
    }

    #[test]
    fn handover_rolls_back_on_wider_listen_and_sigkills_hung_runtime() {
        let (home, files) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let release = release(files.path(), PROGRAM);
        let old_path = home.path().join(".terminalx/bin/terminalx-serve-0.2.82");
        write_executable(&old_path, "#!/bin/sh\n[ \"$1\" = --version ] && echo terminalx-serve 0.2.82 && exit 0\necho 0100007F > \"$HOME/listens\"\nwhile :; do /bin/sleep 1; done\n");
        let overrides = r#"
FAKE_PID=424242
printf '%s\n' "$TXS_ROOT/bin/terminalx-serve-0.2.82" > "$HOME/exe"
printf '100\n' > "$HOME/start"
printf '0100007F\n' > "$HOME/listens"
sleep() { :; }
systemctl() { return 0; }
txs_tries() { return 0; }
txs_serving() { printf '%s\n' "$FAKE_PID"; }
txs_proc_exe() { [ "$1" = "$FAKE_PID" ] && cat "$HOME/exe" 2>/dev/null; }
txs_proc_start() { [ "$1" = "$FAKE_PID" ] && cat "$HOME/start" 2>/dev/null; }
txs_proc_serves() { [ "$1" = "$FAKE_PID" ] && [ -f "$HOME/start" ]; }
txs_listens() { cat "$HOME/listens"; }
txs_as_service() {
  TXS_TOLD="handed over"
  printf '%s\n' "$TXS_ROOT/data/runtime/newhash/terminalx-serve" > "$HOME/exe"
  # Widens from 127.0.0.1 to 0.0.0.0.
  printf '00000000\n' > "$HOME/listens"
  return 0
}
kill() {
  if [ "$2" = "$FAKE_PID" ]; then
    printf '%s %s\n' "$1" "$2" >> "$HOME/kills"
    # Ignores SIGTERM, exits only on SIGKILL.
    if [ "$1" = "-KILL" ]; then rm -f "$HOME/start"; fi
    return 0
  fi
  command kill "$@"
}
"#;
        let out = said(&run_bring_up(home.path(), &release, None, overrides));
        // Clean up the restarted old copy from the test before assertions.
        if let Ok(pid) = std::fs::read_to_string(home.path().join(".terminalx/run/serve-6768.pid")) {
            if let Ok(pid) = pid.trim().parse::<i32>() {
                unsafe { libc::kill(pid, libc::SIGKILL) };
            }
        }
        assert_eq!(out, "TXU error opens_more:00000000\nTXU left back\n");
        let kills = std::fs::read_to_string(home.path().join("kills")).unwrap();
        assert_eq!(kills, "-TERM 424242\n-KILL 424242\n", "hung handed-over runtime must be SIGKILLed after SIGTERM timeout");
        assert!(!home.path().join(".terminalx/current").exists(), "current link restored");
    }

    #[test]
    fn put_back_never_signals_a_recycled_pid_on_handover_or_stop_paths() {
        // 1. Handover path: runtime crashes early and its PID is recycled to another process.
        {
            let (home, files) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
            let release = release(files.path(), PROGRAM);
            let old_path = home.path().join(".terminalx/bin/terminalx-serve-0.2.82");
            write_executable(&old_path, "#!/bin/sh\n[ \"$1\" = --version ] && echo terminalx-serve 0.2.82 && exit 0\necho 0100007F > \"$HOME/listens\"\nwhile :; do /bin/sleep 1; done\n");
            let overrides = r#"
FAKE_PID=424242
printf '%s\n' "$TXS_ROOT/bin/terminalx-serve-0.2.82" > "$HOME/exe"
printf '100\n' > "$HOME/start"
printf '0100007F\n' > "$HOME/listens"
sleep() { :; }
systemctl() { return 0; }
txs_tries() { return 0; }
txs_serving() { printf '%s\n' "$FAKE_PID"; }
txs_proc_exe() { [ "$1" = "$FAKE_PID" ] && cat "$HOME/exe" 2>/dev/null; }
txs_proc_start() { [ "$1" = "$FAKE_PID" ] && cat "$HOME/start" 2>/dev/null; }
txs_proc_serves() { [ "$1" = "$FAKE_PID" ] && [ "$(cat "$HOME/start" 2>/dev/null)" = "100" ]; }
txs_listens() { cat "$HOME/listens"; }
txs_as_service() {
  TXS_TOLD="handed over"
  # Crashed immediately and PID was recycled to an unrelated process (start time 999).
  printf '/usr/bin/unrelated\n' > "$HOME/exe"
  printf '999\n' > "$HOME/start"
  printf '' > "$HOME/listens"
  return 0
}
kill() {
  if [ "$2" = "$FAKE_PID" ]; then
    printf '%s %s\n' "$1" "$2" >> "$HOME/kills"
    return 0
  fi
  command kill "$@"
}
"#;
            let out = said(&run_bring_up(home.path(), &release, None, overrides));
            if let Ok(pid) = std::fs::read_to_string(home.path().join(".terminalx/run/serve-6768.pid")) {
                if let Ok(pid) = pid.trim().parse::<i32>() {
                    unsafe { libc::kill(pid, libc::SIGKILL) };
                }
            }
            assert_eq!(out, "TXU error service_does_not_stay_up\nTXU left back\n");
            assert!(!home.path().join("kills").exists(), "recycled PID must never be signaled");
        }

        // 2. TXS_STOP path: TXS_STOP exits cleanly, PID is recycled, then service fails to come up.
        {
            let (home, files) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
            let release = release(files.path(), PROGRAM);
            let old_path = home.path().join(".terminalx/bin/terminalx-serve-0.2.82");
            write_executable(&old_path, "#!/bin/sh\n[ \"$1\" = --version ] && echo terminalx-serve 0.2.82 && exit 0\necho 0100007F > \"$HOME/listens\"\nwhile :; do /bin/sleep 1; done\n");
            std::fs::create_dir_all(home.path().join(".terminalx/run")).unwrap();
            std::fs::write(home.path().join(".terminalx/run/serve-6768.pid"), "424242\n").unwrap();
            let overrides = r#"
FAKE_PID=424242
printf '%s\n' "$TXS_ROOT/bin/terminalx-serve-0.2.82" > "$HOME/exe"
printf '100\n' > "$HOME/start"
printf '0100007F\n' > "$HOME/listens"
sleep() { :; }
systemctl() {
  case "$2" in
    is-active) return 1 ;;
    *) return 0 ;;
  esac
}
txs_tries() { return 0; }
txs_proc_exe() { [ "$1" = "$FAKE_PID" ] && cat "$HOME/exe" 2>/dev/null; }
txs_proc_start() { [ "$1" = "$FAKE_PID" ] && cat "$HOME/start" 2>/dev/null; }
txs_proc_serves() { [ "$1" = "$FAKE_PID" ] && [ "$(cat "$HOME/start" 2>/dev/null)" = "100" ]; }
txs_listens() { cat "$HOME/listens"; }
txs_as_service() {
  TXS_TOLD="started"
  printf '' > "$HOME/listens"
  return 0
}
kill() {
  if [ "$2" = "$FAKE_PID" ]; then
    printf '%s %s\n' "$1" "$2" >> "$HOME/kills"
    # Exits on stop, and PID is immediately recycled to another process (start time 999).
    printf '999\n' > "$HOME/start"
    return 0
  fi
  command kill "$@"
}
"#;
            let out = said(&run_bring_up(home.path(), &release, Some(424242), overrides));
            if let Ok(pid) = std::fs::read_to_string(home.path().join(".terminalx/run/serve-6768.pid")) {
                if let Ok(pid) = pid.trim().parse::<i32>() {
                    unsafe { libc::kill(pid, libc::SIGKILL) };
                }
            }
            assert_eq!(out, "TXU error service_does_not_come_up\nTXU left back\n");
            let kills = std::fs::read_to_string(home.path().join("kills")).unwrap();
            assert_eq!(kills, "-TERM 424242\n", "TXS_STOP PID must only be signaled once when stopping it, never again in txs_put_back");
        }
    }

    #[test]
    fn put_back_restarts_old_copy_not_waiting_service_after_prior_waits() {
        // 1. Follow-up End it now (TXS_STOP set) after a prior waits press:
        //    current already points to versions/0.2.83 and terminalx.service is active/enabled.
        //    When 0.2.83 widens listening to 0.0.0.0, txs_put_back must disable/stop the
        //    service and restart TXS_OLD (bin/terminalx-serve-0.2.82), never restart the service.
        {
            let (home, files) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
            let release = release(files.path(), PROGRAM);
            let root = home.path().join(".terminalx");
            let old_path = root.join("bin/terminalx-serve-0.2.82");
            write_executable(&old_path, "#!/bin/sh\n[ \"$1\" = --version ] && echo terminalx-serve 0.2.82 && exit 0\necho 0100007F > \"$HOME/listens\"\nwhile :; do /bin/sleep 1; done\n");
            write_executable(&root.join("versions/0.2.83/terminalx-serve"), PROGRAM);
            std::os::unix::fs::symlink("versions/0.2.83", root.join("current")).unwrap();
            std::fs::create_dir_all(root.join("run")).unwrap();
            std::fs::write(root.join("run/serve-6768.pid"), "424242\n").unwrap();
            let overrides = r#"
FAKE_PID=424242
printf '%s\n' "$TXS_ROOT/bin/terminalx-serve-0.2.82" > "$HOME/exe"
printf '100\n' > "$HOME/start"
printf '0100007F\n' > "$HOME/listens"
sleep() { :; }
systemctl() {
  printf '%s\n' "$*" >> "$HOME/systemctl"
  case "$2" in
    is-enabled) echo enabled; return 0 ;;
    is-active) echo active; return 0 ;;
    show) echo 555555; return 0 ;;
    disable) printf '' > "$HOME/listens"; return 0 ;;
    *) return 0 ;;
  esac
}
txs_tries() { return 0; }
txs_proc_exe() { [ "$1" = "$FAKE_PID" ] && cat "$HOME/exe" 2>/dev/null; }
txs_proc_start() { [ "$1" = "$FAKE_PID" ] && cat "$HOME/start" 2>/dev/null; }
txs_proc_serves() { [ "$1" = "$FAKE_PID" ] && [ "$(cat "$HOME/start" 2>/dev/null)" = "100" ]; }
txs_listens() { cat "$HOME/listens"; }
txs_as_service() {
  TXS_TOLD="started"
  # New service opens 0.0.0.0, wider than 127.0.0.1.
  printf '00000000\n' > "$HOME/listens"
  return 0
}
kill() {
  if [ "$2" = "$FAKE_PID" ]; then
    rm -f "$HOME/start"
    return 0
  fi
  command kill "$@"
}
"#;
            let out = said(&run_bring_up(home.path(), &release, Some(424242), overrides));
            let restarted_pid = std::fs::read_to_string(root.join("run/serve-6768.pid")).unwrap();
            if let Ok(pid) = restarted_pid.trim().parse::<i32>() {
                unsafe { libc::kill(pid, libc::SIGKILL) };
            }
            assert_eq!(out, "TXU error opens_more:00000000\nTXU left back\n");
            assert_ne!(restarted_pid.trim(), "424242", "old copy must have been relaunched with a new PID");
            assert_eq!(std::fs::read_to_string(home.path().join("listens")).unwrap().trim(), "0100007F", "old copy must be listening on 127.0.0.1 again");
            let sc = std::fs::read_to_string(home.path().join("systemctl")).unwrap();
            assert!(!sc.lines().any(|line| line.contains(" start ")), "must not restart failing terminalx.service: {sc}");
            assert!(!sc.lines().any(|line| line.contains(" enable ")), "must not re-enable failing terminalx.service: {sc}");
        }

        // 2. Active older systemd service (current -> versions/0.2.82, MainPID == TXS_RUNS):
        //    rolling back restores current to versions/0.2.82 and restarts terminalx.service.
        {
            let (home, files) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
            let release = release(files.path(), PROGRAM);
            let root = home.path().join(".terminalx");
            write_executable(&root.join("versions/0.2.82/terminalx-serve"), "#!/bin/sh\n[ \"$1\" = --version ] && echo terminalx-serve 0.2.82\n");
            std::os::unix::fs::symlink("versions/0.2.82", root.join("current")).unwrap();
            let overrides = r#"
FAKE_PID=424242
printf '%s\n' "$TXS_ROOT/versions/0.2.82/terminalx-serve" > "$HOME/exe"
printf '100\n' > "$HOME/start"
printf '0100007F\n' > "$HOME/listens"
sleep() { :; }
systemctl() {
  printf '%s\n' "$*" >> "$HOME/systemctl"
  case "$2" in
    is-enabled) echo enabled; return 0 ;;
    is-active) echo active; return 0 ;;
    show) echo 424242; return 0 ;;
    start) printf '0100007F\n' > "$HOME/listens"; return 0 ;;
    *) return 0 ;;
  esac
}
txs_tries() { return 0; }
txs_serving() { printf '%s\n' "$FAKE_PID"; }
txs_proc_exe() { [ "$1" = "$FAKE_PID" ] && cat "$HOME/exe" 2>/dev/null; }
txs_proc_start() { [ "$1" = "$FAKE_PID" ] && cat "$HOME/start" 2>/dev/null; }
txs_proc_serves() { [ "$1" = "$FAKE_PID" ] && [ -f "$HOME/start" ]; }
txs_proc_is_service() { [ "$1" = "$FAKE_PID" ]; }
txs_listens() { cat "$HOME/listens"; }
txs_as_service() {
  TXS_TOLD="handed over"
  printf '%s\n' "$TXS_ROOT/data/runtime/newhash/terminalx-serve" > "$HOME/exe"
  printf '00000000\n' > "$HOME/listens"
  return 0
}
kill() {
  if [ "$2" = "$FAKE_PID" ]; then rm -f "$HOME/start"; return 0; fi
  command kill "$@"
}
"#;
            let out = said(&run_bring_up(home.path(), &release, None, overrides));
            assert_eq!(out, "TXU error opens_more:00000000\nTXU left back\n");
            assert_eq!(std::fs::read_link(root.join("current")).unwrap(), Path::new("versions/0.2.82"));
            let sc = std::fs::read_to_string(home.path().join("systemctl")).unwrap();
            assert!(sc.lines().any(|line| line.contains(" start terminalx.service")), "active older service must be restarted: {sc}");
        }
    }

    #[test]
    fn try_again_ignores_waiting_service_and_watches_legacy_handover() {
        for (old_rel, order, opens_wider) in [
            ("bin/terminalx-serve-0.2.82", "424242 555555", false),
            ("bin/terminalx-serve-0.2.82", "555555 424242", false),
            ("bin/terminalx-serve-0.2.82", "424242 555555", true),
            ("versions/0.2.82/terminalx-serve", "424242 555555", false),
            ("versions/0.2.82/terminalx-serve", "555555 424242", false),
        ] {
            let (home, files) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
            let release = release(files.path(), PROGRAM);
            let root = home.path().join(".terminalx");
            write_executable(
                &root.join(old_rel),
                "#!/bin/sh\n[ \"$1\" = --version ] && echo terminalx-serve 0.2.82 && exit 0\necho 0100007F > \"$HOME/listens\"\nwhile :; do /bin/sleep 1; done\n",
            );
            write_executable(&root.join("versions/0.2.83/terminalx-serve"), PROGRAM);
            std::os::unix::fs::symlink("versions/0.2.83", root.join("current")).unwrap();
            let overrides = format!(
                r#"
OLD_PID=424242
WAIT_PID=555555
printf '%s\n' "$TXS_ROOT/{old_rel}" > "$HOME/exe.$OLD_PID"
printf '%s\n' "$TXS_ROOT/versions/0.2.83/terminalx-serve" > "$HOME/exe.$WAIT_PID"
printf '100\n' > "$HOME/start.$OLD_PID"
printf '200\n' > "$HOME/start.$WAIT_PID"
printf '0100007F\n' > "$HOME/listens"
sleep() {{ printf 's\n' >> "$HOME/sleeps"; }}
systemctl() {{
  printf '%s\n' "$*" >> "$HOME/systemctl"
  case "$2" in
    is-enabled) echo enabled; return 0 ;;
    is-active) echo active; return 0 ;;
    show) echo "$WAIT_PID"; return 0 ;;
    disable) rm -f "$HOME/start.$WAIT_PID"; printf '' > "$HOME/listens"; return 0 ;;
    *) return 0 ;;
  esac
}}
txs_tries() {{ return 0; }}
txs_serving() {{ printf '%s\n' {order}; }}
txs_proc_exe() {{ cat "$HOME/exe.$1" 2>/dev/null; }}
txs_proc_start() {{ cat "$HOME/start.$1" 2>/dev/null; }}
txs_proc_serves() {{ [ -f "$HOME/start.$1" ]; }}
txs_proc_is_service() {{ [ "$1" = "$WAIT_PID" ]; }}
txs_listens() {{ cat "$HOME/listens"; }}
txs_as_service() {{
  TXS_TOLD="handed over"
  # The running legacy copy hands over, while WAIT_PID stays as versions/0.2.83 --service.
  printf '%s\n' "$TXS_ROOT/data/runtime/newhash/terminalx-serve" > "$HOME/exe.$OLD_PID"
  if [ "{wider}" = "1" ]; then printf '00000000\n' > "$HOME/listens"; fi
  return 0
}}
kill() {{
  if [ "$2" = "$OLD_PID" ]; then rm -f "$HOME/start.$OLD_PID"; return 0; fi
  command kill "$@"
}}
"#,
                wider = u8::from(opens_wider),
            );
            let out = said(&run_bring_up(home.path(), &release, None, &overrides));
            if let Ok(pid) = std::fs::read_to_string(root.join("run/serve-6768.pid")) {
                if let Ok(pid) = pid.trim().parse::<i32>() {
                    unsafe { libc::kill(pid, libc::SIGKILL) };
                }
            }
            if opens_wider {
                assert_eq!(out, "TXU error opens_more:00000000\nTXU left back\n", "{old_rel} ({order})");
                let sc = std::fs::read_to_string(home.path().join("systemctl")).unwrap();
                assert!(!sc.lines().any(|line| line.contains(" start ")), "must not restart waiting service on rollback: {sc}");
            } else {
                assert!(out.contains("TXU done service\n"), "{old_rel} ({order}): {out}");
                let sleeps = std::fs::read_to_string(home.path().join("sleeps")).unwrap_or_default();
                assert_eq!(sleeps.lines().count(), 10, "{old_rel} ({order}): must run 10-step post-handover watch");
            }
        }
    }
}
