#!/usr/bin/env bash
set -euo pipefail

# Renew OrcaIT SSL certificates and enable unattended auto-renewal + auto-reload.
# Run on the VPS from the OrcaIT repository root:
#   bash scripts/renew-ssl.sh

WEBROOT="/var/www/certbot"
CERT_NAME="orcait.com.au"
DOMAINS=(
  "orcait.com.au"
  "www.orcait.com.au"
  "crm.orcait.com.au"
)

if [ "$(id -u)" -eq 0 ]; then
  SUDO=""
else
  SUDO="sudo"
fi

echo "==> 1. Ensuring webroot directory exists: ${WEBROOT}"
${SUDO} mkdir -p "${WEBROOT}/.well-known/acme-challenge"

echo "==> 2. Stopping certbot daemon (if running) and updating nginx container"
docker compose stop certbot >/dev/null 2>&1 || true
docker compose up -d nginx

echo "==> 3. Validating and reloading nginx config"
docker compose exec -T nginx nginx -t
docker compose exec -T nginx nginx -s reload

echo "==> 4. Verifying HTTP-01 ACME challenge path via nginx"
PROBE_TOKEN="acme-probe-$(date +%s)"
PROBE_FILE="${WEBROOT}/.well-known/acme-challenge/${PROBE_TOKEN}"
cleanup() {
  ${SUDO} rm -f "${PROBE_FILE}"
}
trap cleanup EXIT
echo "ok" | ${SUDO} tee "${PROBE_FILE}" > /dev/null

for host in "${DOMAINS[@]}"; do
  status=$(curl -sS -o /dev/null -w "%{http_code}" -H "Host: ${host}" "http://127.0.0.1/.well-known/acme-challenge/${PROBE_TOKEN}")
  if [ "${status}" != "200" ]; then
    echo "ERROR: ACME challenge probe failed for ${host} (HTTP ${status})." >&2
    echo "Check nginx/nginx.conf and that /var/www/certbot is mounted into nginx." >&2
    exit 1
  fi
  echo "   OK: http://${host}/.well-known/acme-challenge/ -> 200"
done

echo "==> 5. Renewing ${CERT_NAME} certificate via webroot (switches renewal config off standalone)"
DOMAIN_ARGS=()
for d in "${DOMAINS[@]}"; do
  DOMAIN_ARGS+=(-d "${d}")
done

docker compose run --rm --entrypoint certbot certbot certonly \
  --webroot -w "${WEBROOT}" \
  --cert-name "${CERT_NAME}" \
  "${DOMAIN_ARGS[@]}" \
  --non-interactive \
  --keep-until-expiring

echo "==> 6. Renewing any other due certificates on this server"
docker compose run --rm --entrypoint certbot certbot renew \
  --webroot -w "${WEBROOT}" \
  --non-interactive

echo "==> 7. Reloading nginx to serve renewed certificates immediately"
docker compose exec -T nginx nginx -t
docker compose exec -T nginx nginx -s reload

echo "==> 8. Verifying future auto-renewal with --dry-run"
docker compose run --rm --entrypoint certbot certbot renew \
  --webroot -w "${WEBROOT}" \
  --non-interactive \
  --dry-run

echo "==> 9. Current certificates:"
docker compose run --rm --entrypoint certbot certbot certificates

echo "==> 10. Starting unattended certbot auto-renewal container"
docker compose up -d certbot

echo ""
echo "Done! Automatic renewal (every 12h in certbot container) and zero-downtime nginx reload (every 6h) are now active."
