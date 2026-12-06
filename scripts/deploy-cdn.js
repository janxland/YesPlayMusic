// deploy-cdn.js - 部署 YesPlayMusic 到腾讯云 COS
// 链路实现（凭证链/上传/重试）收敛在 @roginx/deploy-kit，本文件只留 music 项目特有逻辑：
// 分支闸门、产物防泄漏、REVALIDATE 缓存策略、CI env 密钥直用。
const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');
const dotenv = require('dotenv');
// kit 是 ESM 包；Node >=22.12 / 24 默认支持 require(esm)（CI node 24，本机 22.23）
const { deployDist, getAllFiles } = require('@roginx/deploy-kit');

const rootDir = path.resolve(__dirname, '..');

// 公网 COS（music.roginx.ink）只发布 master。跟弹功能在 feat/keyboard-live，
// 属内部使用，禁止上线 —— 而构建取的是当前工作区，所以在错误的分支上跑这条
// 命令就会把内部代码推到公网。
const FORBIDDEN_IN_PUBLIC = /keyboard-live/i;
function currentBranch() {
  return execSync('git rev-parse --abbrev-ref HEAD', {
    cwd: rootDir,
    encoding: 'utf8',
  }).trim();
}

function assertDeployableBranch() {
  const branch = currentBranch();
  if (branch === 'master') return;
  console.error(`❌ 当前分支是 ${branch}，deploy:cdn 只允许从 master 发布。`);
  console.error('   非公开功能（如跟弹）不得上传到公网 COS。');
  console.error('   请先执行: git checkout master');
  process.exit(1);
}

// `--check-only`：在 build 之前先过闸门，避免在错误分支上白跑一次构建。
if (process.argv.includes('--check-only')) {
  assertDeployableBranch();
  console.log('✅ 分支闸门通过（master）');
  process.exit(0);
}

function loadEnv() {
  const candidates = ['.env.production', '.env.local', '.env'];
  for (const file of candidates) {
    const envPath = path.join(rootDir, file);
    if (fs.existsSync(envPath)) {
      dotenv.config({ path: envPath });
      return file;
    }
  }
  return null;
}

const envFile = loadEnv();
if (!envFile) {
  console.warn('未找到 .env 文件，将使用 process.env 中的变量');
} else {
  console.log(`已加载环境变量: ${envFile}`);
}

// DIST_DIR：统一流水线（deploy-web.yml）三份构建变体分目录输出（dist-cos 等），
// 上传哪个目录由此指定；本地 `pnpm deploy:cdn` 不设此值，行为不变（仍是 dist）
const distDir = path.join(rootDir, process.env.DIST_DIR || 'dist');

/**
 * 入口/更新链路文件的缓存策略（文件名不带 hash，内容随发版变化）。
 *
 *  - 不能一年强缓存：sw.js 曾因 REVALIDATE_PATTERN 只匹配 service-worker.js
 *    而落进桶默认策略，被 CDN 缓存 30 天，PWA 更新传不下去。
 *  - 也不再用 no-cache：腾讯 CDN 对 no-cache 资源不建边缘缓存（实测每次
 *    Cache Miss 回源），每次访问都是一次 COS 计费读请求。
 *  - 折中 public, max-age=300：浏览器与 CDN 各缓存 5 分钟。发版延迟 ≤5 分钟；
 *    入口回源从「每次访问」降到「每 5 分钟每边缘」。SW 主脚本的更新检查本就
 *    绕过浏览器 HTTP 缓存（updateViaCache 默认 imports），新鲜度由 CDN 层的
 *    5 分钟 TTL 吸收 —— 与 web.dev/Workbox 的 SW 更新建议一致。
 */
const REVALIDATE_PATTERN =
  /(^|\/)index\.html$|(^|\/)sw\.js$|(^|\/)workbox-.*\.js$|(^|\/)visualizer-worker\.js$|precache-manifest\..*\.js$|(^|\/)(robots\.txt|sitemap\.xml|llms\.txt|manifest\.webmanifest)$/;
function buildCacheControl(relativePath) {
  return REVALIDATE_PATTERN.test(relativePath)
    ? 'public, max-age=300, must-revalidate'
    : 'max-age=31536000, immutable';
}

// 分支对了还不够：dist 可能是上一次在别的分支 build 的残留。
function assertNoForbiddenArtifacts(files) {
  const leaked = files.filter(f => FORBIDDEN_IN_PUBLIC.test(path.relative(distDir, f)));
  if (!leaked.length) return;
  console.error(`❌ dist 含非公开产物，拒绝上传（共 ${leaked.length} 个）:`);
  leaked.slice(0, 10).forEach(f =>
    console.error(`   ${path.relative(distDir, f)}`)
  );
  console.error('   请在 master 上重新 build 后再发布。');
  process.exit(1);
}

async function main() {
  assertDeployableBranch();

  if (!fs.existsSync(distDir)) {
    console.error('错误: dist 目录不存在，请先运行 npm run build');
    process.exit(1);
  }
  assertNoForbiddenArtifacts(getAllFiles(distDir));

  await deployDist({
    distDir,
    configName: process.env.COS_CONFIG_NAME || 'music',
    prefix: process.env.COS_PREFIX || 'www/music/dist',
    // CI（deploy-web.yml）注入 COS_SECRET_ID/KEY secrets：允许直接用；本地无密钥时
    // deployDist 内部自动走 OAuth→STS
    allowEnvKeys: true,
    concurrency: parseInt(process.env.COS_UPLOAD_CONCURRENCY, 10) || 20,
    cacheControlFor: buildCacheControl,
    // v2 流水线不清理远端（hash 不可变 + 本机 rsync --delete 分管清理）
    clean: null,
    // CI 的 COS secrets 是桶级权限，getService 列桶会 403，用 headBucket 探测
    permissionCheck: process.env.COS_SECRET_ID ? 'head-bucket' : 'list-buckets',
    cdnDomain: process.env.COS_CDN_DOMAIN,
  });
}

main().catch(err => {
  console.error('部署失败:', err.message || err);
  process.exit(1);
});
