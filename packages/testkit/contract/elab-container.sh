#!/bin/sh
# Ephemeral eLabFTW 6.0.9 + MySQL 8.4 on Apple `container` (macOS), else on `docker compose` with
# docker-compose.test.yml (Linux, Windows). Web is published on 127.0.0.1 only.
#   elab-container.sh up | down | run <cmd...>
#   run = up, then <cmd> with ELAB_URL / ELAB_OWNER_KEY / ELAB_PEER_KEY exported, and always down on exit.
set -eu
HERE=$(cd "$(dirname "$0")" && pwd)
. "$HERE/images.env"
NAME=elabox-contract
PORT=${ELAB_PORT:-3148}
ELAB_URL="http://127.0.0.1:$PORT"
export ELAB_URL ELAB_OWNER_KEY ELAB_PEER_KEY ELAB_PORT="$PORT"

container_down() {
  container stop "$NAME-web" "$NAME-db" >/dev/null 2>&1 || true
  container delete --force "$NAME-web" "$NAME-db" >/dev/null 2>&1 || true
  container network delete "$NAME-net" >/dev/null 2>&1 || true
}

wait_for() { # <seconds> <cmd...>
  n=$1; shift
  until "$@" >/dev/null 2>&1; do
    n=$((n - 1)); [ "$n" -gt 0 ] || { echo "timeout: $*" >&2; return 1; }
    sleep 1
  done
}

container_up() {
  container network create "$NAME-net" >/dev/null
  container run -d --progress none --name "$NAME-db" --network "$NAME-net" \
    -e MYSQL_ROOT_PASSWORD=contract-root -e MYSQL_DATABASE=elabftw \
    -e MYSQL_USER=elabftw -e MYSQL_PASSWORD=contract-db \
    "$MYSQL_IMAGE" >/dev/null
  DB_IP=$(container inspect "$NAME-db" | node -e '
    const c = JSON.parse(require("fs").readFileSync(0, "utf8"))[0];
    process.stdout.write(c.status.networks[0].ipv4Address.split("/")[0]);')
  wait_for 180 container exec "$NAME-db" mysqladmin ping -h127.0.0.1 -uelabftw -pcontract-db --silent
  # elabimg 6.x runs unprivileged (upstream compose: user 1000:1000 + tmpfs for its writable dirs).
  container run -d --progress none --name "$NAME-web" --network "$NAME-net" -p "127.0.0.1:$PORT:8080" \
    --user 1000:1000 --tmpfs /run --tmpfs /var/cache/elabftw \
    --tmpfs /var/lib/elabftw/uploads --tmpfs /var/lib/elabftw/exports \
    -e DB_HOST="$DB_IP" -e DB_NAME=elabftw -e DB_USER=elabftw -e DB_PASSWORD=contract-db \
    -e SECRET_KEY="$ELAB_SECRET_KEY" -e SITE_URL="$ELAB_URL" \
    -e DISABLE_HTTPS=true -e PHP_TIMEZONE=UTC -e TZ=UTC \
    "$ELAB_IMAGE" >/dev/null
  wait_for 180 container exec "$NAME-web" sh /etc/nginx/healthcheck.sh
  container exec -i "$NAME-web" sh -c 'cat > /var/cache/elabftw/php/seed.yml' < "$HERE/seed.yml"
  container exec "$NAME-web" /elabftw/bin/init db:populate /var/cache/elabftw/php/seed.yml -y --fast >/dev/null
}

compose() { docker compose --env-file "$HERE/images.env" -f "$HERE/docker-compose.test.yml" "$@"; }
compose_down() { compose down -v >/dev/null 2>&1 || true; }
compose_up() {
  compose up -d --wait --quiet-pull
  compose exec -T web /elabftw/bin/init db:populate /var/lib/elabftw/seed.yml -y --fast >/dev/null
}

if command -v container >/dev/null 2>&1; then
  RT=container
elif command -v docker >/dev/null 2>&1; then
  RT=compose
else
  echo "elab-container.sh needs Apple \`container\` or Docker (\`docker compose\`)" >&2
  exit 1
fi
down() { "${RT}_down"; }
up() {
  down
  "${RT}_up"
  wait_for 60 curl -fsS -H "Authorization: $ELAB_OWNER_KEY" "$ELAB_URL/api/v2/users/me"
  echo "eLabFTW 6.0.9 ready at $ELAB_URL"
}

case "${1:-}" in
  up) up ;;
  down) down ;;
  run) shift; trap down EXIT INT TERM; up; "$@" ;;
  *) echo "usage: $0 up|down|run <cmd...>" >&2; exit 2 ;;
esac
