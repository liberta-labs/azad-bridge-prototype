#!/usr/bin/env bash
# Runs a job on a rented Runpod pod and turns the pod off afterwards, so that a run nobody is
# watching stops being billed for its GPU.
#
#   pod-guard.sh <cap seconds> <grace seconds> <log file> <command> [argument...]
#
# The pod stops itself, by its own call to Runpod with the key every pod is given, when the first
# of these happens:
#
#   - the command has ended, with any exit code, and the grace time after it has passed
#   - the cap has passed since this script started, whatever the command is doing
#
# The grace time is for whoever started the run to copy the results off and remove the pod
# themselves. Nothing here needs their machine: started with nohup, the script goes on when the
# connection drops, and the cap is kept by a process of its own, which outlives this one.
#
# A stop frees the GPU and clears the pod's container disk. It keeps the pod's volume disk, which
# Runpod bills by its size until the pod is removed. So the command writes what must survive under
# the volume's folder, /workspace, and the log file belongs there too. If the pod is still running
# after several stops, it asks to be removed instead, which ends every charge and loses the volume.
#
# A stopped pod starts again only on its own machine, and another renter can take that machine's
# GPU as soon as the stop frees it. The volume is then read by starting the pod with no GPU, which
# Runpod's console offers and the start action of its REST API does not. So whoever started the
# run copies the results off in the grace time, and the stopped pod's volume is what is left when
# nobody was there.
#
# Before the command starts, the script checks that the machine says which pod it is, holds the
# pod's key and has runpodctl. If one is missing, the command is not started: a job that could not
# be turned off is not run. The key itself is first used by the stop: a pod's key may stop and
# remove its pod, and Runpod refuses it a read of the pod, so there is no call to try it with.
#
# The script covers a pod from the moment it is started on it, and no sooner. A pod that nobody
# ever connects to needs a cap in its own start command, set when the pod is created. Where the
# image's own start command is /start.sh, as in Runpod's PyTorch images, the pod's command is:
#
#   bash -c '(sleep <cap seconds>; runpodctl stop pod "$RUNPOD_POD_ID") & exec /start.sh'
set -uo pipefail

usage() {
  echo "usage: pod-guard.sh <cap seconds> <grace seconds> <log file> <command> [argument...]" >&2
  exit 2
}
whole() {
  case "$1" in
    '' | *[!0-9]*) usage ;;
  esac
}

# The cap's own process: pod-guard.sh --cap <cap seconds> <log file>
keeping_cap=0
if [ "${1:-}" = "--cap" ]; then
  keeping_cap=1
  shift
  [ "$#" -eq 2 ] || usage
  set -- "$1" 0 "$2" true
fi
[ "$#" -ge 4 ] || usage
cap="$1"
grace="$2"
log="$3"
shift 3
whole "$cap"
whole "$grace"

# How long to wait for a stop to take, and how many stops are tried before a removal.
retry="${POD_GUARD_RETRY_SECONDS:-60}"
stops="${POD_GUARD_STOPS:-5}"

# A shell opened over SSH lacks the pod's own variables. Runpod keeps them in this file.
if [ -f /etc/rp_environment ]; then
  set -a
  . /etc/rp_environment
  set +a
fi

mkdir -p "$(dirname "$log")"
say() { echo "[pod-guard $(date -u +%H:%M:%S)] $*" >> "$log"; }

# One call to Runpod about this pod, in the older form of runpodctl's commands or the newer one.
runpod() {
  case "$1" in
    stop) runpodctl stop pod "$RUNPOD_POD_ID" || runpodctl pod stop "$RUNPOD_POD_ID" ;;
    remove) runpodctl remove pod "$RUNPOD_POD_ID" || runpodctl pod delete "$RUNPOD_POD_ID" ;;
  esac
}

# Never returns: a stop that takes ends this process with the pod.
turn_off() {
  local why="$1" tries=0
  while true; do
    tries=$((tries + 1))
    if [ "$tries" -le "$stops" ]; then
      say "stopping the pod: $why (try $tries)"
      runpod stop >> "$log" 2>&1
    else
      say "the pod is still running: removing it: $why (try $tries)"
      runpod remove >> "$log" 2>&1
    fi
    sleep "$retry"
  done
}

if [ "$keeping_cap" -eq 1 ]; then
  sleep "$cap"
  turn_off "the cap of $cap seconds has passed"
fi

refuse() {
  say "not started: $1"
  echo "pod-guard: not started: $1" >&2
  exit 1
}
[ -n "${RUNPOD_POD_ID:-}" ] || refuse "this machine does not say which Runpod pod it is"
[ -n "${RUNPOD_API_KEY:-}" ] || refuse "this machine holds no Runpod key for its pod"
command -v runpodctl > /dev/null || refuse "runpodctl is not on this machine"

self="$(cd "$(dirname "$0")" && pwd)/$(basename "$0")"
if command -v setsid > /dev/null; then
  setsid bash "$self" --cap "$cap" "$log" > /dev/null 2>&1 < /dev/null &
else
  nohup bash "$self" --cap "$cap" "$log" > /dev/null 2>&1 < /dev/null &
fi

say "started, with a cap of $cap seconds and a grace of $grace: $*"
"$@" >> "$log" 2>&1
code=$?
say "work ended with exit $code"
sleep "$grace"
turn_off "the work ended with exit $code"
