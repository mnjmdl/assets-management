#!/usr/bin/env bash
set -e

# ==============================================================================
# Assets Management — One-Command Multi-Factory Auto Deploy to Ubuntu Server
# Deploys Web (3000) + 3 Factory APIs (api-abl, api-cetbd, api-cmbd)
# ==============================================================================
# Usage:
#   npm run deploy:prod
#   DEPLOY_SERVER_IP=192.168.65.50 DEPLOY_SERVER_USER=administrator npm run deploy:prod
# ==============================================================================

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "${ROOT_DIR}"

# Read deploy config from .env if present
if [ -f .env ]; then
  set -a
  eval "$(grep -E '^(DEPLOY_|SERVER_)' .env 2>/dev/null || true)"
  set +a
fi

SERVER_IP="${DEPLOY_SERVER_IP:-192.168.65.50}"
SERVER_USER="${DEPLOY_SERVER_USER:-administrator}"
SERVER_PORT="${DEPLOY_SERVER_PORT:-22}"
TARGET_DIR="${DEPLOY_TARGET_DIR:-/var/www/assets-management}"
WEB_PORT="${DEPLOY_WEB_PORT:-3000}"
ARCHIVE_NAME="deploy-ubuntu.tar.gz"

# Read factory API ports from .env.<factory> if available
get_env_port() {
  local file="$1"
  local fallback="$2"
  if [ -f "$file" ]; then
    local val
    val=$(grep -E '^API_PORT=' "$file" | head -n1 | cut -d'=' -f2 | tr -d '"'\''[:space:]')
    if [ -n "$val" ]; then
      echo "$val"
      return
    fi
  fi
  echo "$fallback"
}

ABL_PORT=$(get_env_port ".env.abl" "3001")
CETBD_PORT=$(get_env_port ".env.cetbd" "3003")
CMBD_PORT=$(get_env_port ".env.cmbd" "3004")

echo "======================================================================"
echo "🚀 Assets Management — Multi-Factory Ubuntu Production Auto-Deploy"
echo "======================================================================"
echo "📍 Target Host : ${SERVER_USER}@${SERVER_IP}:${SERVER_PORT}"
echo "📂 Target Path : ${TARGET_DIR}"
echo "🧩 Services    : Web (:${WEB_PORT}), ABL (:${ABL_PORT}), CETBD (:${CETBD_PORT}), CMBD (:${CMBD_PORT})"
echo "======================================================================"

# If user is not pre-set in environment or .env, ask for it
if [ -z "${SERVER_USER}" ]; then
  read -r -p "Enter SSH username for ${SERVER_IP} [default: administrator]: " INPUT_USER
  SERVER_USER="${INPUT_USER:-administrator}"
fi

# Step 1: Build & Package Standalone Multi-Factory Ubuntu Distribution
echo ""
echo "📦 Step 1/4: Building and packaging Web + 3 Factory APIs..."
npm run build
npm run package:ubuntu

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
echo "⚙️  Step 3/4: Updating files and reloading all 4 services on remote server..."
ssh -p "${SERVER_PORT}" -t "${SERVER_USER}@${SERVER_IP}" bash -c "'
  set -e
  echo \"📂 Checking destination directory ${TARGET_DIR}...\"
  sudo mkdir -p \"${TARGET_DIR}\"

  # Backup production root .env and web/.env
  if [ -f \"${TARGET_DIR}/.env\" ]; then
    echo \"💾 Backing up production root .env...\"
    sudo cp \"${TARGET_DIR}/.env\" /tmp/assets-mgmt-root.env.backup
  fi
  if [ -f \"${TARGET_DIR}/web/.env\" ]; then
    echo \"💾 Backing up web/.env...\"
    sudo cp \"${TARGET_DIR}/web/.env\" /tmp/assets-mgmt-web.env.backup
  fi

  # Backup .env and uploads/ for each of the 3 factory API folders
  for F in api-abl api-cetbd api-cmbd; do
    if [ -f \"${TARGET_DIR}/\${F}/.env\" ]; then
      echo \"💾 Backing up \${F}/.env...\"
      sudo cp \"${TARGET_DIR}/\${F}/.env\" \"/tmp/assets-mgmt-\${F}.env.backup\"
    fi
    if [ -d \"${TARGET_DIR}/\${F}/uploads\" ]; then
      echo \"💾 Preserving \${F}/uploads/...\"
      sudo rm -rf \"/tmp/assets-mgmt-\${F}-uploads.backup\"
      sudo cp -a \"${TARGET_DIR}/\${F}/uploads\" \"/tmp/assets-mgmt-\${F}-uploads.backup\"
    fi
  done

  echo \"📦 Extracting archive to ${TARGET_DIR}...\"
  sudo tar --warning=no-unknown-keyword -xzf \"/tmp/${ARCHIVE_NAME}\" --strip-components=1 -C \"${TARGET_DIR}\"

  # Restore production root .env and web/.env
  if [ -f /tmp/assets-mgmt-root.env.backup ]; then
    echo \"🔁 Restoring production root .env...\"
    sudo cp /tmp/assets-mgmt-root.env.backup \"${TARGET_DIR}/.env\"
    sudo rm -f /tmp/assets-mgmt-root.env.backup
  fi
  if [ -f /tmp/assets-mgmt-web.env.backup ]; then
    echo \"🔁 Restoring web/.env...\"
    sudo cp /tmp/assets-mgmt-web.env.backup \"${TARGET_DIR}/web/.env\"
    sudo rm -f /tmp/assets-mgmt-web.env.backup
  fi

  # Restore .env and uploads/ for each factory API folder
  for F in api-abl api-cetbd api-cmbd; do
    if [ -f \"/tmp/assets-mgmt-\${F}.env.backup\" ]; then
      echo \"🔁 Restoring \${F}/.env...\"
      sudo cp \"/tmp/assets-mgmt-\${F}.env.backup\" \"${TARGET_DIR}/\${F}/.env\"
      sudo rm -f \"/tmp/assets-mgmt-\${F}.env.backup\"
    fi
    if [ -d \"/tmp/assets-mgmt-\${F}-uploads.backup\" ]; then
      echo \"🔁 Restoring \${F}/uploads/...\"
      sudo mkdir -p \"${TARGET_DIR}/\${F}/uploads\"
      sudo cp -a \"/tmp/assets-mgmt-\${F}-uploads.backup/.\" \"${TARGET_DIR}/\${F}/uploads/\"
      sudo rm -rf \"/tmp/assets-mgmt-\${F}-uploads.backup\"
    fi
  done

  # Set file ownership and permissions before editing restored .env files
  echo \"🔒 Setting permissions...\"
  sudo chown -R \$(whoami):\$(whoami) \"${TARGET_DIR}\"
  chmod +x \"${TARGET_DIR}\"/*.sh \"${TARGET_DIR}\"/api-*/*.sh \"${TARGET_DIR}\"/web/*.sh 2>/dev/null || true

  # Enforce correct factory ports in restored .env files so reboots never revert ports
  set_env_key() {
    local file=\"\$1\"
    local key=\"\$2\"
    local val=\"\$3\"
    if [ -f \"\$file\" ]; then
      if grep -qE \"^\${key}=\" \"\$file\"; then
        sed -i \"s|^\${key}=.*|\${key}=\${val}|\" \"\$file\"
      else
        echo \"\${key}=\${val}\" >> \"\$file\"
      fi
    fi
  }
  set_env_key \"${TARGET_DIR}/api-abl/.env\" \"API_PORT\" \"${ABL_PORT}\"
  set_env_key \"${TARGET_DIR}/api-abl/.env\" \"PORT\" \"${ABL_PORT}\"
  set_env_key \"${TARGET_DIR}/api-cetbd/.env\" \"API_PORT\" \"${CETBD_PORT}\"
  set_env_key \"${TARGET_DIR}/api-cetbd/.env\" \"PORT\" \"${CETBD_PORT}\"
  set_env_key \"${TARGET_DIR}/api-cmbd/.env\" \"API_PORT\" \"${CMBD_PORT}\"
  set_env_key \"${TARGET_DIR}/api-cmbd/.env\" \"PORT\" \"${CMBD_PORT}\"

  # Reload all 4 application services with PM2 and force-save dump for server reboots
  echo \"🔄 Reloading PM2 services (Web + 3 Factory APIs)...\"
  cd \"${TARGET_DIR}\"
  if command -v pm2 >/dev/null 2>&1; then
    pm2 delete assets-api-abl assets-api-cetbd assets-api-cmbd assets-web 2>/dev/null || true
    pm2 start ecosystem.config.js --update-env
    pm2 save --force 2>/dev/null || pm2 save 2>/dev/null || true
    pm2 status
  else
    echo \"⚠️  PM2 not found on server. Run ${TARGET_DIR}/install.sh or start.sh manually.\"
  fi

  # Remove temp archive from server
  rm -f \"/tmp/${ARCHIVE_NAME}\"
'"

# Step 4: Health Checks
echo ""
echo "🩺 Step 4/4: Performing health checks on ${SERVER_IP}..."
sleep 3
WEB_CODE=$(curl -s -o /dev/null -w "%{http_code}" --connect-timeout 5 "http://${SERVER_IP}:${WEB_PORT}" || true)
ABL_CODE=$(curl -s -o /dev/null -w "%{http_code}" --connect-timeout 5 "http://${SERVER_IP}:${ABL_PORT}/api/v1/health" || true)
CETBD_CODE=$(curl -s -o /dev/null -w "%{http_code}" --connect-timeout 5 "http://${SERVER_IP}:${CETBD_PORT}/api/v1/health" || true)
CMBD_CODE=$(curl -s -o /dev/null -w "%{http_code}" --connect-timeout 5 "http://${SERVER_IP}:${CMBD_PORT}/api/v1/health" || true)

echo ""
echo "======================================================================"
echo "📊 Deployment Health Summary (${SERVER_IP}):"
echo "🌐 Web Portal  (:${WEB_PORT})  -> HTTP ${WEB_CODE}"
echo "🏭 ABL API     (:${ABL_PORT})  -> HTTP ${ABL_CODE}"
echo "🏭 CETBD API   (:${CETBD_PORT})  -> HTTP ${CETBD_CODE}"
echo "🏭 CMBD API    (:${CMBD_PORT})  -> HTTP ${CMBD_CODE}"
echo "======================================================================"

if [ "${WEB_CODE}" != "200" ] && [ "${WEB_CODE}" != "307" ] && [ "${WEB_CODE}" != "302" ]; then
  echo "⚠️  Check PM2 logs if any service did not respond:"
  echo "   ssh -p ${SERVER_PORT} ${SERVER_USER}@${SERVER_IP} 'pm2 logs --lines 30'"
fi
