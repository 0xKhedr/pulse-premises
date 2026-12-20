#!/bin/sh
set -eu

umask 077
webhook_url="${PULSE_URL%/}/api/v3/pulse/webhooks/gateway-attempt"
hook_dir="$(mktemp -d /tmp/ttn-hook.XXXXXX)"
curl_cfg="$hook_dir/curl.cfg"
escaped_secret="$(printf '%s' "$PULSE_WEBHOOK_SECRET" | sed 's/\\/\\\\/g; s/"/\\"/g')"
printf 'header = "X-Pulse-Webhook-Secret: %s"\n' "$escaped_secret" > "$curl_cfg"

(
    while true; do
        curl -fsS -m 3 -o /dev/null -K "$curl_cfg" \
            -H "Content-Type: application/json" \
            --data-binary '{"heartbeat":true}' \
            "$webhook_url" 2>/dev/null || true
        sleep 15
    done
) < /dev/null &
heartbeat_pid=$!
trap 'kill "$heartbeat_pid" 2>/dev/null || true; rm -rf "$hook_dir"' EXIT

retry_after=0
while IFS= read -r line; do
    printf '%s\n' "$line" >&2
    case "$line" in
        *gatewayserver*|*/traffic/*|*/router-info*)
            case "$line" in
                *\"error\"*)
                    if [ "${#line}" -le 60000 ]; then
                        now="$(date +%s)"
                        if [ "$now" -ge "$retry_after" ]; then
                            if ! printf '%s' "$line" | curl -fsS -m 3 -o /dev/null -K "$curl_cfg" \
                                -H "Content-Type: application/json" \
                                --data-binary @- \
                                "$webhook_url" 2>/dev/null; then
                                retry_after=$((now + 10))
                            fi
                        fi
                    fi
                    ;;
            esac
            ;;
    esac
done
