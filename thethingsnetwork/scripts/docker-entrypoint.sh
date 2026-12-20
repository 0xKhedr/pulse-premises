#!/bin/sh
set -eu

# Keep the mounted template unchanged and restrict access to the rendered config
umask 077
envsubst < /config/ttn-lw-stack-docker.yml > /tmp/ttn-lw-stack.yml

if [ "${1:-}" = start ]; then
    stack-init.sh

    fifo_dir="$(mktemp -d /tmp/ttn-stderr.XXXXXX)"
    mkfifo "$fifo_dir/stderr"
    gateway-discovery-webhook.sh < "$fifo_dir/stderr" &
    exec 2> "$fifo_dir/stderr"
fi

exec ttn-lw-stack -c /tmp/ttn-lw-stack.yml --log.format json "$@"
