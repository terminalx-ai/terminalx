#!/usr/bin/env bash
# A server nobody uses must leave the processor alone.
#
#   scripts/remote-runtime/idle-processor-time.sh <terminalx-serve> [seconds]
#
# Starts the runtime on a data directory of its own, reads every file in there
# once, as a backup or a status command would, and then does nothing. Over the
# next minute the whole process may use at most LIMIT percent of one
# processor. The one read is what matters: on Linux it used to wake the
# settings watcher, whose own read woke it again, without an end.
#
# Linux only: it reads /proc.
set -euo pipefail

serve=$(realpath "${1:?which terminalx-serve?}")
seconds=${2:-60}
LIMIT=3

home=$(mktemp -d)
pid=
finish() {
  if [ -n "$pid" ]; then kill "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true; fi
  rm -rf "$home"
}
trap finish EXIT

mkdir -m 700 "$home/data"
printf '{"notifications":true}\n' > "$home/data/settings.json"
# Without the long grace it would rest, and end, in the middle of the minute.
(cd "$home" && exec env HOME="$home" TERMINALX_DEV_MEMORY_KEYCHAIN=1 "$serve" --idle-grace-seconds 3600 --data-dir "$home/data" --log-file "$home/log" > "$home/out" 2>&1 < /dev/null) &
pid=$!

# "ready" is the first thing it says on its standard output.
for _ in $(seq 120); do
  if grep -qs '"type":"ready"' "$home/out" "$home/log"; then break; fi
  if ! kill -0 "$pid" 2>/dev/null; then echo "the runtime ended while it started:"; tail -20 "$home/out" "$home/log"; exit 1; fi
  sleep 0.5
done
grep -qs '"type":"ready"' "$home/out" "$home/log" || { echo "the runtime was not ready within a minute:"; tail -20 "$home/out" "$home/log"; exit 1; }

# What a start leaves to do is done by then.
sleep 5
find "$home/data" -type f -exec cat {} + > /dev/null
sleep 2

# Processor time so far, in clock ticks, from a stat file of /proc. The name in
# it may hold spaces and brackets: the numbers start behind the last one.
ticks() {
  local stat fields
  stat=$(cat "$1" 2>/dev/null) || return 1
  read -r -a fields <<< "${stat##*) }"
  echo $((fields[11] + fields[12]))
}
# "<thread> <ticks> <name>" for each.
threads() {
  local task used
  for task in /proc/"$pid"/task/*; do
    if used=$(ticks "$task/stat"); then echo "${task##*/} $used $(tr ' ' '_' < "$task/comm" 2>/dev/null)"; fi
  done | sort
}
ended() { echo "the runtime ended meanwhile:"; tail -20 "$home/out" "$home/log"; exit 1; }

threads > "$home/before"
before=$(ticks /proc/"$pid"/stat) || ended
sleep "$seconds"
after=$(ticks /proc/"$pid"/stat) || ended
threads > "$home/after"

tenths=$(((after - before) * 1000 / $(getconf CLK_TCK) / seconds))
echo "idle for $seconds s: $((tenths / 10)).$((tenths % 10)) % of one processor (at most $LIMIT %)"
if [ "$tenths" -gt $((LIMIT * 10)) ]; then
  echo "clock ticks by thread:"
  join "$home/before" "$home/after" | awk '$4 > $2 { print $4 - $2, $3 }' | sort -rn | sed -n 1,8p
  exit 1
fi
