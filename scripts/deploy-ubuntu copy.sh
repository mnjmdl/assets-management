#!/usr/bin/env bash
set -e

# ==============================================================================
# Employee Care — One-Command Auto Deploy to Ubuntu Production Server
# ==============================================================================
# Usage:
#   npm run deploy:prod
#   DEPLOY_SERVER_USER=username npm run deploy:prod
# ==============================================================================

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "${ROOT_DIR}"

# Read deploy config from .env if present
if [ -f .env ]; then
  set -a
  eval "$(grep -E '^(DEPLOY_SERVER_|SERVER_)' .env 2>/dev/null || true)"
  set +a
fi

SERVER_IP="${DEPLOY_SERVER_IP:-192.168.65.50}"
SERVER_USER="${DEPLOY_SERVER_USER:-}"
SERVER_PORT="${DEPLOY_SERVER_PORT:-22}"
TARGET_DIR="${DEPLOY_TARGET_DIR:-/var/www/employee-care}"
SERVICE_NAME="employee-care"
ARCHIVE_NAME="employee-care-ubuntu-standalone.tar.gz"

echo "======================================================================"
echo "🚀 Employee Care — Ubuntu Production Auto-Deploy"
echo "======================================================================"
echo "📍 Target Host : ${SERVER_IP}:${SERVER_PORT}"
echo "📂 Target Path : ${TARGET_DIR}"
echo "======================================================================"

# If user is not pre-set in environment or .env, ask for it
if [ -z "${SERVER_USER}" ]; then
  read -r -p "Enter SSH username for ${SERVER_IP} [default: $(whoami)]: " INPUT_USER
  SERVER_USER="${INPUT_USER:-$(whoami)}"
fi

# Step 1: Package Standalone Build
echo ""
echo "📦 Step 1/4: Packaging standalone production distribution..."
bash scripts/package-standalone.sh

if [ ! -f "${ARCHIVE_NAME}" ]; then
  echo "❌ Error: Distribution archive ${ARCHIVE_NAME} was not generated."
  exit 1
fi

ARCHIVE_SIZE=$(du -h "${ARCHIVE_NAME}" | cut -f1)
echo "✓ Archive prepared: ${ARCHIVE_NAME} (${ARCHIVE_SIZE})"

# Step 2: Upload Package to Server
echo ""
echo "📤 Step 2/4: Uploading package to ${SERVER_USER}@${SERVER_IP}:/tmp/..."
scp -P "${SERVER_PORT}" "${ARCHIVE_NAME}" "${SERVER_USER}@${SERVER_IP}:/tmp/${ARCHIVE_NAME}"
echo "✓ Upload complete"

# Step 3: Remote Extraction & Service Reload
echo ""
echo "⚙️  Step 3/4: Updating files and reloading service on remote server..."
ssh -p "${SERVER_PORT}" -t "${SERVER_USER}@${SERVER_IP}" bash -c "'
  set -e
  echo \"📂 Checking destination directory ${TARGET_DIR}...\"
  sudo mkdir -p \"${TARGET_DIR}\"

  # Backup production .env
  if [ -f \"${TARGET_DIR}/.env\" ]; then
    echo \"💾 Backing up production .env configuration...\"
    sudo cp \"${TARGET_DIR}/.env\" /tmp/employee-care.env.backup
  fi

  echo \"📦 Extracting archive to ${TARGET_DIR}...\"
  sudo tar --warning=no-unknown-keyword -xzf \"/tmp/${ARCHIVE_NAME}\" --strip-components=1 -C \"${TARGET_DIR}\"

  # Restore production .env
  if [ -f /tmp/employee-care.env.backup ]; then
    echo \"🔁 Restoring production .env...\"
    sudo cp /tmp/employee-care.env.backup \"${TARGET_DIR}/.env\"
    sudo rm -f /tmp/employee-care.env.backup
  fi

  # Set file ownership and permissions
  echo \"🔒 Setting permissions...\"
  sudo chown -R www-data:www-data \"${TARGET_DIR}\" 2>/dev/null || sudo chown -R \$(whoami):\$(whoami) \"${TARGET_DIR}\"
  sudo chmod +x \"${TARGET_DIR}/start.sh\"

  # Reload application service
  echo \"🔄 Reloading application service...\"
  if command -v pm2 >/dev/null 2>&1 && pm2 describe \"${SERVICE_NAME}\" >/dev/null 2>&1; then
    echo \"Using PM2 reload...\"
    pm2 reload \"${SERVICE_NAME}\" || pm2 restart \"${SERVICE_NAME}\"
    pm2 save 2>/dev/null || true
  elif systemctl is-active --quiet \"${SERVICE_NAME}\" 2>/dev/null || [ -f /etc/systemd/system/${SERVICE_NAME}.service ]; then
    echo \"Using systemd restart...\"
    sudo systemctl restart \"${SERVICE_NAME}\"
  else
    echo \"⚠️  Starting service with PM2...\"
    cd \"${TARGET_DIR}\"
    if command -v pm2 >/dev/null 2>&1; then
      pm2 start ecosystem.config.cjs
      pm2 save 2>/dev/null || true
    fi
  fi

  # Remove temp archive from server
  rm -f \"/tmp/${ARCHIVE_NAME}\"
'"

# Step 4: Health Check
echo ""
echo "🩺 Step 4/4: Performing health check on http://${SERVER_IP}:3002..."
sleep 3
HTTP_CODE=$(curl -s -o /dev/null -w "%{http_code}" --connect-timeout 5 "http://${SERVER_IP}:3002" || true)

if [ "${HTTP_CODE}" = "200" ] || [ "${HTTP_CODE}" = "307" ] || [ "${HTTP_CODE}" = "302" ]; then
  echo ""
  echo "======================================================================"
  echo "✅ Deployment Successful! Server is active (HTTP ${HTTP_CODE})"
  echo "🌐 Application live at: http://${SERVER_IP}:3002"
  echo "======================================================================"
else
  echo ""
  echo "⚠️  Health check returned HTTP ${HTTP_CODE}. Please verify logs on server:"
  echo "   ssh ${SERVER_USER}@${SERVER_IP} 'pm2 logs ${SERVICE_NAME} --lines 30'"
fi
