const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const ROOT_DIR = path.resolve(__dirname, '..');
const DEPLOY_DIR = path.join(ROOT_DIR, 'deploy-ubuntu');
const DEPLOY_WEB_DIR = path.join(DEPLOY_DIR, 'web');
const DEPLOY_NGINX_DIR = path.join(DEPLOY_DIR, 'nginx');

// Helper to parse .env file into key-value object
function parseEnvFile(filePath) {
  const vars = {};
  if (!fs.existsSync(filePath)) return vars;
  const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
  for (const l of lines) {
    const trimmed = l.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const i = trimmed.indexOf('=');
    if (i !== -1) {
      const k = trimmed.slice(0, i).trim();
      let v = trimmed.slice(i + 1).trim();
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
        v = v.slice(1, -1);
      }
      vars[k] = v;
    }
  }
  return vars;
}

function serializeEnv(vars) {
  return Object.entries(vars)
    .map(([k, v]) => {
      const needsQuotes = /\s|;|#/.test(String(v));
      return `${k}=${needsQuotes ? `"${String(v).replace(/"/g, '\\"')}"` : v}`;
    })
    .join('\n') + '\n';
}

const rootEnvVars = parseEnvFile(path.join(ROOT_DIR, '.env'));

const FACTORIES = [
  { id: 'abl', dirName: 'api-abl', envFile: '.env.abl', defaultPort: 3001, defaultCode: 'ABL', defaultName: 'Crystal / ABL Group' },
  { id: 'cetbd', dirName: 'api-cetbd', envFile: '.env.cetbd', defaultPort: 3003, defaultCode: 'CETBD', defaultName: 'CETBD Enterprise' },
  { id: 'cmbd', dirName: 'api-cmbd', envFile: '.env.cmbd', defaultPort: 3004, defaultCode: 'CMBD', defaultName: 'Crystal Martin Bangladesh' },
].map((f) => {
  const fVars = parseEnvFile(path.join(ROOT_DIR, f.envFile));
  const merged = {
    ...rootEnvVars,
    ...fVars,
    COMPANY_CODE: fVars.COMPANY_CODE || f.defaultCode,
    COMPANY_NAME: fVars.COMPANY_NAME || f.defaultName,
    API_PORT: String(fVars.API_PORT || f.defaultPort),
    NODE_ENV: 'production',
  };
  merged.PORT = merged.API_PORT;
  return {
    ...f,
    port: Number(merged.API_PORT),
    envVars: merged,
    dir: path.join(DEPLOY_DIR, f.dirName),
  };
});

const DEPLOY_API_DIR = FACTORIES[0].dir;

console.log('🚀 Starting Standalone Multi-Factory Production Packaging for Ubuntu Linux...');

// 1. Clean deploy-ubuntu directory
if (fs.existsSync(DEPLOY_DIR)) {
  console.log('🧹 Cleaning existing deploy-ubuntu/ directory...');
  try {
    fs.rmSync(DEPLOY_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch (err) {
    // Fallback for external/exFAT drives on macOS where AppleDouble (._*) files can cause ENOTEMPTY
    execSync(`dot_clean -m "${DEPLOY_DIR}" 2>/dev/null || true; rm -rf "${DEPLOY_DIR}"`, { stdio: 'inherit' });
  }
}
fs.mkdirSync(DEPLOY_WEB_DIR, { recursive: true });
fs.mkdirSync(DEPLOY_API_DIR, { recursive: true });
fs.mkdirSync(DEPLOY_NGINX_DIR, { recursive: true });

// 2. Package Web (Next.js Standalone)
console.log('📦 Assembling Standalone Web Application for Ubuntu...');
const standaloneSrc = path.join(ROOT_DIR, 'apps/web/.next/standalone');
if (!fs.existsSync(standaloneSrc)) {
  throw new Error('apps/web/.next/standalone not found! Run "npm run build --workspace=@repo/web" first.');
}

// Copy standalone output (apps/web and node_modules)
const standaloneWebSrc = path.join(standaloneSrc, 'apps/web');
fs.cpSync(standaloneWebSrc, DEPLOY_WEB_DIR, { recursive: true });

const standaloneRootModules = path.join(standaloneSrc, 'node_modules');
if (fs.existsSync(standaloneRootModules)) {
  fs.cpSync(standaloneRootModules, path.join(DEPLOY_WEB_DIR, 'node_modules'), { recursive: true });
}

// Copy public assets
const webPublicSrc = path.join(ROOT_DIR, 'apps/web/public');
if (fs.existsSync(webPublicSrc)) {
  fs.cpSync(webPublicSrc, path.join(DEPLOY_WEB_DIR, 'public'), { recursive: true });
}

// Copy static assets (.next/static -> .next/static inside deploy-ubuntu/web)
const webStaticSrc = path.join(ROOT_DIR, 'apps/web/.next/static');
if (fs.existsSync(webStaticSrc)) {
  fs.cpSync(webStaticSrc, path.join(DEPLOY_WEB_DIR, '.next/static'), { recursive: true });
}

// Copy Web env (.env.local / .env) into deploy-ubuntu/web/.env
const webEnvSrc = fs.existsSync(path.join(ROOT_DIR, 'apps/web/.env.local'))
  ? path.join(ROOT_DIR, 'apps/web/.env.local')
  : fs.existsSync(path.join(ROOT_DIR, 'apps/web/.env'))
    ? path.join(ROOT_DIR, 'apps/web/.env')
    : null;
if (webEnvSrc) {
  fs.copyFileSync(webEnvSrc, path.join(DEPLOY_WEB_DIR, '.env'));
}

// Add Linux bash runner for Web
const startWebSh = `#!/usr/bin/env bash
# Start Next.js Standalone Web Server
export PORT=3000
export HOSTNAME="0.0.0.0"
export NODE_ENV=production
exec node server.js
`;
fs.writeFileSync(path.join(DEPLOY_WEB_DIR, 'start-web.sh'), startWebSh, { mode: 0o755 });

// 3. Package API (NestJS)
console.log('📦 Assembling Standalone Backend API for Ubuntu...');
const apiDistSrc = path.join(ROOT_DIR, 'apps/api/dist');
fs.cpSync(apiDistSrc, path.join(DEPLOY_API_DIR, 'dist'), { recursive: true });

// Fix relative require paths in deploy-ubuntu/api/dist generated by NestJS Swagger plugin
function fixRequiresInDir(dir) {
  const files = fs.readdirSync(dir);
  for (const f of files) {
    const full = path.join(dir, f);
    if (fs.statSync(full).isDirectory()) {
      fixRequiresInDir(full);
    } else if (f.endsWith('.js')) {
      let code = fs.readFileSync(full, 'utf8');
      if (code.includes('packages/types/dist/index')) {
        code = code.replace(/require\(["'][^"']*packages\/types\/dist\/index["']\)/g, 'require("@repo/types")');
        fs.writeFileSync(full, code);
      }
    }
  }
}
fixRequiresInDir(path.join(DEPLOY_API_DIR, 'dist'));

// Copy packages/types to relative path as a dual fallback
const deployPkgTypes = path.join(DEPLOY_DIR, 'packages/types/dist');
fs.mkdirSync(deployPkgTypes, { recursive: true });
fs.cpSync(path.join(ROOT_DIR, 'packages/types/dist'), deployPkgTypes, { recursive: true });

// Copy API package.json
fs.copyFileSync(path.join(ROOT_DIR, 'apps/api/package.json'), path.join(DEPLOY_API_DIR, 'package.json'));

// Copy Prisma schema and generated client with Ubuntu Debian OpenSSL 3.0.x engine
const prismaGeneratedSrc = path.join(ROOT_DIR, 'packages/database/generated/client');
const prismaDeployDest = path.join(DEPLOY_API_DIR, 'prisma-client');
fs.cpSync(prismaGeneratedSrc, prismaDeployDest, { recursive: true });

// Copy runtime production node_modules for API
console.log('📦 Resolving all transitive production dependencies for API...');
const apiModules = path.join(DEPLOY_API_DIR, 'node_modules');
fs.mkdirSync(apiModules, { recursive: true });

// Copy @repo packages into deploy-ubuntu/api/node_modules/@repo
const repoDest = path.join(apiModules, '@repo');
fs.mkdirSync(repoDest, { recursive: true });
fs.cpSync(path.join(ROOT_DIR, 'packages/types/dist'), path.join(repoDest, 'types/dist'), { recursive: true });
fs.copyFileSync(path.join(ROOT_DIR, 'packages/types/package.json'), path.join(repoDest, 'types/package.json'));

fs.cpSync(path.join(ROOT_DIR, 'packages/validators/dist'), path.join(repoDest, 'validators/dist'), { recursive: true });
fs.copyFileSync(path.join(ROOT_DIR, 'packages/validators/package.json'), path.join(repoDest, 'validators/package.json'));

// Link @repo/database to the Prisma client in deploy
const dbPkgDest = path.join(repoDest, 'database');
fs.mkdirSync(dbPkgDest, { recursive: true });
fs.cpSync(path.join(ROOT_DIR, 'packages/database/prisma'), path.join(dbPkgDest, 'prisma'), { recursive: true });
fs.cpSync(prismaGeneratedSrc, path.join(dbPkgDest, 'generated/client'), { recursive: true });
fs.copyFileSync(path.join(ROOT_DIR, 'packages/database/package.json'), path.join(dbPkgDest, 'package.json'));

// Recursively collect and copy all production dependencies using package-lock.json
const lockfilePath = path.join(ROOT_DIR, 'package-lock.json');
const pl = JSON.parse(fs.readFileSync(lockfilePath, 'utf8'));
const apiDeps = new Set();

function addPkgDeps(pkgKey) {
  const pkg = pl.packages[pkgKey];
  if (!pkg) return;
  const deps = Object.assign({}, pkg.dependencies, pkg.optionalDependencies);
  for (const [depName, version] of Object.entries(deps)) {
    if (depName.startsWith('@repo/')) continue;
    let resolvedKey = pkgKey + '/node_modules/' + depName;
    if (!pl.packages[resolvedKey]) {
      resolvedKey = 'node_modules/' + depName;
    }
    if (pl.packages[resolvedKey] && !apiDeps.has(depName)) {
      apiDeps.add(depName);
      addPkgDeps(resolvedKey);
    }
  }
}

addPkgDeps('apps/api');
addPkgDeps('packages/database');
addPkgDeps('packages/types');
addPkgDeps('packages/validators');

for (const [k, v] of Object.entries(pl.packages)) {
  if (k.startsWith('node_modules/')) {
    const topName = k.replace(/^node_modules\//, '').split('/node_modules/')[0];
    if (apiDeps.has(topName)) {
      const deps = Object.assign({}, v.dependencies, v.optionalDependencies);
      for (const d of Object.keys(deps)) {
        if (!d.startsWith('@repo/')) {
          apiDeps.add(d);
        }
      }
    }
  }
}

// Critical runtime helpers
['tslib', '@prisma/client', 'dotenv', 'dotenv-expand', 'reflect-metadata', 'rxjs', 'process-nextick-args', 'core-util-is', 'isarray', 'util-deprecate', 'string_decoder', 'bcryptjs'].forEach(d => apiDeps.add(d));

console.log(`📦 Copying ${apiDeps.size} production modules into deploy-ubuntu/api/node_modules...`);
for (const mod of apiDeps) {
  const srcMod = path.join(ROOT_DIR, 'node_modules', mod);
  if (fs.existsSync(srcMod)) {
    const destMod = path.join(apiModules, mod);
    fs.mkdirSync(path.dirname(destMod), { recursive: true });
    fs.cpSync(srcMod, destMod, { recursive: true, dereference: true });
  }
}

// Copy root .env template to deploy-ubuntu/.env
if (fs.existsSync(path.join(ROOT_DIR, '.env'))) {
  fs.copyFileSync(path.join(ROOT_DIR, '.env'), path.join(DEPLOY_DIR, '.env'));
} else if (fs.existsSync(path.join(ROOT_DIR, '.env.example'))) {
  fs.copyFileSync(path.join(ROOT_DIR, '.env.example'), path.join(DEPLOY_DIR, '.env'));
}

// Replicate base API bundle to each factory folder and write factory-specific .env + start-api.sh
for (let i = 0; i < FACTORIES.length; i++) {
  const f = FACTORIES[i];
  if (i > 0) {
    console.log(`📦 Cloning API bundle into deploy-ubuntu/${f.dirName}/ (Port ${f.port})...`);
    fs.cpSync(DEPLOY_API_DIR, f.dir, { recursive: true });
  } else {
    console.log(`📦 Configured primary API bundle in deploy-ubuntu/${f.dirName}/ (Port ${f.port})...`);
  }

  fs.writeFileSync(path.join(f.dir, '.env'), serializeEnv(f.envVars));
  fs.mkdirSync(path.join(f.dir, 'uploads', f.envVars.COMPANY_CODE.toLowerCase(), 'photos'), { recursive: true });
  fs.mkdirSync(path.join(f.dir, 'uploads', f.envVars.COMPANY_CODE.toLowerCase(), 'documents'), { recursive: true });

  const startApiSh = `#!/usr/bin/env bash
# Start NestJS Backend API Server (${f.envVars.COMPANY_CODE})
export COMPANY_CODE="${f.envVars.COMPANY_CODE}"
export COMPANY_NAME="${f.envVars.COMPANY_NAME}"
export API_PORT=${f.port}
export PORT=${f.port}
export NODE_ENV=production
exec node dist/main.js
`;
  fs.writeFileSync(path.join(f.dir, 'start-api.sh'), startApiSh, { mode: 0o755 });
}

// 4. Add Nginx Configuration
const nginxConf = `# =============================================================================
# Crystal Martin Assets Management & Auditing System
# Nginx Reverse Proxy for Ubuntu Server
# =============================================================================

server {
    listen 80;
    listen [::]:80;
    server_name _;

    client_max_body_size 50M;

    gzip on;
    gzip_vary on;
    gzip_proxied any;
    gzip_comp_level 6;
    gzip_types text/plain text/css text/xml application/json application/javascript application/rss+xml application/atom+xml image/svg+xml;

    add_header X-Frame-Options "SAMEORIGIN" always;
    add_header X-XSS-Protection "1; mode=block" always;
    add_header X-Content-Type-Options "nosniff" always;
    add_header Referrer-Policy "strict-origin-when-cross-origin" always;

    # 1. API Endpoints & Swagger Documentation -> NestJS Backend (Port 3001)
    location /api/docs {
        proxy_pass http://127.0.0.1:3001/api/docs;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }

    location /api/v1/ {
        proxy_pass http://127.0.0.1:3001/api/v1/;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection 'upgrade';
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_cache_bypass $http_upgrade;
        proxy_connect_timeout 300s;
        proxy_send_timeout 300s;
        proxy_read_timeout 300s;
    }

    location /api/ {
        rewrite ^/api/(.*)$ /api/v1/$1 break;
        proxy_pass http://127.0.0.1:3001;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection 'upgrade';
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_cache_bypass $http_upgrade;
        proxy_connect_timeout 300s;
        proxy_send_timeout 300s;
        proxy_read_timeout 300s;
    }

    # 2. Uploaded Media & Documents -> NestJS Static Uploads (Port 3001)
    location /uploads/ {
        proxy_pass http://127.0.0.1:3001/uploads/;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        expires 30d;
        add_header Cache-Control "public, no-transform";
    }

    # 3. Next.js Static Assets Caching
    location /_next/static/ {
        proxy_pass http://127.0.0.1:3000/_next/static/;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        expires 365d;
        add_header Cache-Control "public, max-age=31536000, immutable";
    }

    # 4. Web Application Frontend -> Next.js (Port 3000)
    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection 'upgrade';
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_cache_bypass $http_upgrade;
    }
}
`;
fs.writeFileSync(path.join(DEPLOY_NGINX_DIR, 'assets-management.conf'), nginxConf);

// 5. Add PM2 Ecosystem Config for Standalone Ubuntu
const ecosystemConf = `const path = require('path');
const fs = require('fs');

function loadEnv(filePath) {
  const vars = {};
  if (fs.existsSync(filePath)) {
    const lines = fs.readFileSync(filePath, 'utf8').split('\\n');
    for (const l of lines) {
      const trimmed = l.trim();
      if (trimmed && !trimmed.startsWith('#') && trimmed.includes('=')) {
        const i = trimmed.indexOf('=');
        const k = trimmed.slice(0, i).trim();
        let v = trimmed.slice(i + 1).trim();
        if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
          v = v.slice(1, -1);
        }
        vars[k] = v;
      }
    }
  }
  return vars;
}

const rootEnv = loadEnv(path.resolve(__dirname, '.env'));

const factories = [
  { name: 'assets-api-abl', cwd: './api-abl', port: ${FACTORIES[0].port}, code: '${FACTORIES[0].envVars.COMPANY_CODE}' },
  { name: 'assets-api-cetbd', cwd: './api-cetbd', port: ${FACTORIES[1].port}, code: '${FACTORIES[1].envVars.COMPANY_CODE}' },
  { name: 'assets-api-cmbd', cwd: './api-cmbd', port: ${FACTORIES[2].port}, code: '${FACTORIES[2].envVars.COMPANY_CODE}' },
];

module.exports = {
  apps: [
    ...factories.map((f) => {
      const apiEnv = loadEnv(path.resolve(__dirname, f.cwd, '.env'));
      const port = Number(apiEnv.API_PORT || f.port);
      return {
        name: f.name,
        script: 'dist/main.js',
        cwd: f.cwd,
        instances: 1,
        autorestart: true,
        watch: false,
        max_memory_restart: '1G',
        env: {
          ...rootEnv,
          ...apiEnv,
          NODE_ENV: 'production',
          API_PORT: port,
          PORT: port,
        },
      };
    }),
    {
      name: 'assets-web',
      script: 'server.js',
      cwd: './web',
      instances: 1,
      autorestart: true,
      watch: false,
      max_memory_restart: '1G',
      env: {
        ...rootEnv,
        ...loadEnv(path.resolve(__dirname, 'web/.env')),
        NODE_ENV: 'production',
        PORT: 3000,
        HOSTNAME: '0.0.0.0',
      },
    },
  ],
};
`;
fs.writeFileSync(path.join(DEPLOY_DIR, 'ecosystem.config.js'), ecosystemConf);

// 6. Add Standalone Start and Stop Scripts
const startAllSh = `#!/usr/bin/env bash
# Start Crystal Martin Assets Services (Web + 3 Factory APIs) on Ubuntu

DIR="$(cd "$(dirname "\${BASH_SOURCE[0]}")" && pwd)"
cd "$DIR"

mkdir -p logs

if command -v pm2 >/dev/null 2>&1; then
    echo "Starting services with PM2..."
    pm2 startOrReload ecosystem.config.js --update-env
    pm2 save
    pm2 status
else
    echo "PM2 not found. Starting with background nohup..."
    
    # Kill previous instances if running
    fuser -k ${FACTORIES[0].port}/tcp >/dev/null 2>&1 || true
    fuser -k ${FACTORIES[1].port}/tcp >/dev/null 2>&1 || true
    fuser -k ${FACTORIES[2].port}/tcp >/dev/null 2>&1 || true
    fuser -k 3000/tcp >/dev/null 2>&1 || true

    echo "Starting ABL API on port ${FACTORIES[0].port}..."
    (cd api-abl && nohup ./start-api.sh > ../logs/api-abl.log 2>&1 &)

    echo "Starting CETBD API on port ${FACTORIES[1].port}..."
    (cd api-cetbd && nohup ./start-api.sh > ../logs/api-cetbd.log 2>&1 &)

    echo "Starting CMBD API on port ${FACTORIES[2].port}..."
    (cd api-cmbd && nohup ./start-api.sh > ../logs/api-cmbd.log 2>&1 &)
    
    echo "Starting Web on port 3000..."
    (cd web && nohup ./start-web.sh > ../logs/web.log 2>&1 &)

    sleep 2
    echo "Services started in background."
    echo "Logs are available at $DIR/logs/"
fi
`;
fs.writeFileSync(path.join(DEPLOY_DIR, 'start.sh'), startAllSh, { mode: 0o755 });

const stopAllSh = `#!/usr/bin/env bash
# Stop Crystal Martin Assets Services on Ubuntu

DIR="$(cd "$(dirname "\${BASH_SOURCE[0]}")" && pwd)"
cd "$DIR"

if command -v pm2 >/dev/null 2>&1; then
    echo "Stopping PM2 services..."
    pm2 stop ecosystem.config.js
else
    echo "Stopping background processes on ports 3000, ${FACTORIES[0].port}, ${FACTORIES[1].port}, ${FACTORIES[2].port}..."
    fuser -k ${FACTORIES[0].port}/tcp >/dev/null 2>&1 || true
    fuser -k ${FACTORIES[1].port}/tcp >/dev/null 2>&1 || true
    fuser -k ${FACTORIES[2].port}/tcp >/dev/null 2>&1 || true
    fuser -k 3000/tcp >/dev/null 2>&1 || true
    echo "Services stopped."
fi
`;
fs.writeFileSync(path.join(DEPLOY_DIR, 'stop.sh'), stopAllSh, { mode: 0o755 });

// 7. Add Automated Ubuntu One-Click Setup Script
const installSh = `#!/usr/bin/env bash
# One-click installer for Standalone Ubuntu Package
set -e

RED='\\033[0;31m'
GREEN='\\033[0;32m'
YELLOW='\\033[1;33m'
BLUE='\\033[0;34m'
NC='\\033[0m'

echo -e "\${BLUE}====================================================\${NC}"
echo -e "\${BLUE}  Crystal Martin Assets Management (Ubuntu Standalone)  \${NC}"
echo -e "\${BLUE}====================================================\${NC}"

DIR="$(cd "$(dirname "\${BASH_SOURCE[0]}")" && pwd)"
cd "$DIR"

# 1. Check Node.js
if ! command -v node >/dev/null 2>&1; then
    echo -e "\${YELLOW}Node.js not detected. Installing Node.js 20 LTS...\${NC}"
    sudo apt-get update
    sudo apt-get install -y curl ca-certificates
    curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
    sudo apt-get install -y nodejs
else
    echo -e "\${GREEN}✓ Node.js detected: \$(node -v)\${NC}"
fi

# 2. Check PM2
if ! command -v pm2 >/dev/null 2>&1; then
    echo -e "\${YELLOW}Installing PM2 Process Manager globally...\${NC}"
    sudo npm install -g pm2
fi

# 3. Configure Nginx
if ! command -v nginx >/dev/null 2>&1; then
    echo -e "\${YELLOW}Nginx not installed. Installing Nginx via apt...\${NC}"
    sudo apt-get update
    sudo apt-get install -y nginx
fi

echo -e "\${YELLOW}Configuring Nginx Reverse Proxy...\${NC}"
sudo mkdir -p /etc/nginx/sites-available /etc/nginx/sites-enabled
sudo cp nginx/assets-management.conf /etc/nginx/sites-available/assets-management
sudo ln -sf /etc/nginx/sites-available/assets-management /etc/nginx/sites-enabled/assets-management
sudo rm -f /etc/nginx/sites-enabled/default 2>/dev/null || true
sudo nginx -t && sudo systemctl reload nginx
echo -e "\${GREEN}✓ Nginx configured and reloaded on port 80.\${NC}"

# 4. Set permissions & Start services
chmod +x "$DIR"/*.sh "$DIR"/api-*/*.sh "$DIR"/web/*.sh 2>/dev/null || true

echo -e "\${YELLOW}Starting Application Services with PM2...\${NC}"
pm2 startOrReload ecosystem.config.js --update-env
pm2 save

echo -e "\${GREEN}====================================================\${NC}"
echo -e "\${GREEN}   ✓ Standalone Deployment Ready on Ubuntu!         \${NC}"
echo -e "\${GREEN}====================================================\${NC}"
echo -e "Web Portal:  http://localhost/ (or http://<server-ip>/)"
echo -e "API Server:  http://localhost/api/v1 (or http://<server-ip>/api/v1)"
echo -e "Swagger API: http://localhost/api/docs"
`;
fs.writeFileSync(path.join(DEPLOY_DIR, 'install.sh'), installSh, { mode: 0o755 });

// 8. Add README for Ubuntu administrators
const readmeMd = `# Crystal Martin Assets Management — Standalone Ubuntu Package

This self-contained package runs the **NestJS Backend API** and **Next.js Web Portal** on Ubuntu Linux with **ZERO \`npm install\`** or build steps required.

## Package Contents
\`\`\`
deploy-ubuntu/
├── api/                  # Standalone NestJS API (Port 3001) + Prisma Debian/Ubuntu Linux Engine
│   ├── dist/             # Compiled backend code
│   ├── prisma-client/    # Linux query engine (libquery_engine-debian-openssl-3.0.x.so.node)
│   ├── uploads/          # Uploaded equipment photos & docs
│   ├── .env              # Environment config
│   └── start-api.sh      # Direct runner
├── web/                  # Standalone Next.js Web Portal (Port 3000)
│   ├── server.js         # Self-contained Node.js web server
│   ├── public/           # Static assets, logos, icons
│   ├── .next/static/     # Compiled UI client chunks & CSS
│   └── start-web.sh      # Direct runner
├── nginx/
│   └── assets-management.conf  # Reverse proxy config for port 80
├── ecosystem.config.js   # PM2 process manager config
├── install.sh            # Automated one-click installer
├── start.sh              # Start both services
└── stop.sh               # Stop both services
\`\`\`

## Quick Start on Ubuntu

### 1. Extract the Archive
\`\`\`bash
tar -xzf deploy-ubuntu.tar.gz -C /var/www/assets-management
cd /var/www/assets-management
\`\`\`

### 2. Configure Database (.env)
Edit \`api/.env\` with your enterprise MSSQL server address:
\`\`\`env
DATABASE_URL="sqlserver://192.168.45.51:1433;database=AssetsManagement;user=cmaautocutter;password=Crystal@123;encrypt=true;trustServerCertificate=true"
\`\`\`

### 3. Run One-Click Installer
\`\`\`bash
chmod +x *.sh api/*.sh web/*.sh
./install.sh
\`\`\`

## Management Commands
- Check status: \`pm2 status\`
- View logs: \`pm2 logs\`
- Restart: \`pm2 restart all\`
- Stop: \`./stop.sh\`
`;
fs.writeFileSync(path.join(DEPLOY_DIR, 'README.md'), readmeMd);

// 9. Compress into deploy-ubuntu.tar.gz and deploy-ubuntu.zip
console.log('📦 Compressing into deploy-ubuntu.tar.gz (preserves Linux permissions)...');
try {
  const tarPath = path.join(ROOT_DIR, 'deploy-ubuntu.tar.gz');
  if (fs.existsSync(tarPath)) fs.unlinkSync(tarPath);
  execSync('COPYFILE_DISABLE=1 tar --no-mac-metadata -czf deploy-ubuntu.tar.gz deploy-ubuntu', {
    cwd: ROOT_DIR,
    env: { ...process.env, COPYFILE_DISABLE: '1' },
  });
  const sizeMb = (fs.statSync(tarPath).size / (1024 * 1024)).toFixed(2);
  console.log(`🗜️  Created deploy-ubuntu.tar.gz successfully (${sizeMb} MB)`);
} catch (err) {
  console.warn('⚠️  Could not create tar.gz automatically:', err.message);
}

try {
  const zipPath = path.join(ROOT_DIR, 'deploy-ubuntu.zip');
  if (fs.existsSync(zipPath)) fs.unlinkSync(zipPath);
  execSync('zip -r -q -y deploy-ubuntu.zip deploy-ubuntu', { cwd: ROOT_DIR });
  const sizeMb = (fs.statSync(zipPath).size / (1024 * 1024)).toFixed(2);
  console.log(`🗜️  Created deploy-ubuntu.zip successfully (${sizeMb} MB)`);
} catch (err) {
  console.warn('⚠️  Could not create zip automatically:', err.message);
}

console.log('\\n✅ Standalone Ubuntu package successfully assembled at:');
console.log('   📁 ' + DEPLOY_DIR);
console.log('   🗜️  ' + path.join(ROOT_DIR, 'deploy-ubuntu.tar.gz'));
console.log('   🗜️  ' + path.join(ROOT_DIR, 'deploy-ubuntu.zip') + '\\n');
console.log('🎉 This package requires ZERO npm install or build on the Ubuntu server.');
