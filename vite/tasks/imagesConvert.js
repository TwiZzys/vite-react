// ============================================================================
// IMAGE SCRIPT — DEV COPY & BUILD SYSTEM OPTIMIZATION
// ============================================================================

import fs from 'fs';
import fsp from 'fs/promises';
import path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import chokidar from 'chokidar';

const execFileAsync = promisify(execFile);

// ---------------- MODE ----------------
const isBuild = process.argv.includes('build');
const isDev = !isBuild;

// ---------------- PATHS ----------------
const globalSrc = 'src/assets/images/src';
const componentsDir = 'src/components';
const devOutputDir = 'src/assets/images';
const buildOutputDir = 'dist/images';
const outputDir = isBuild ? buildOutputDir : devOutputDir;

// ---------------- CONFIG ----------------
const rasterExts = ['.png', '.jpg', '.jpeg'];
const svgExts = ['.svg'];
const generatedFormats = ['.webp', '.avif'];
const excludeFolder = 'sprite-src';

const BUILD_CONCURRENCY = 7;
const DEV_CONCURRENCY = 7;

// ---------------- FLAGS ----------------
let isInitialRun = true;

// ---------------- UTILS ----------------
function normalize(p) {
  return p.replace(/\\/g, '/');
}

async function ensureDir(dir) {
  await fsp.mkdir(dir, { recursive: true });
}

async function fileExists(p) {
  try {
    await fsp.access(p);
    return true;
  } catch {
    return false;
  }
}

async function getMtimeMs(filePath) {
  try {
    const stat = await fsp.stat(filePath);
    return stat.mtimeMs;
  } catch {
    return null;
  }
}

async function isUpToDate(src, dest) {
  const srcMtime = await getMtimeMs(src);
  if (srcMtime === null) return false;

  const destMtime = await getMtimeMs(dest);
  if (destMtime === null) return false;

  return destMtime >= srcMtime;
}

function isGenerated(filePath) {
  return generatedFormats.includes(path.extname(filePath).toLowerCase());
}

function isExcluded(filePath) {
  return normalize(filePath).includes(`/${excludeFolder}/`);
}

async function runBin(bin, args) {
  await execFileAsync(bin, args);
}

async function runWithConcurrency(items, limit, worker) {
  if (!Array.isArray(items) || items.length === 0) return;
  const concurrency = Math.max(1, Math.min(limit, items.length));
  let index = 0;

  const workers = Array.from({ length: concurrency }, async () => {
    while (index < items.length) {
      const current = items[index++];
      await worker(current);
    }
  });

  await Promise.all(workers);
}

// ---------------- PATH RESOLVERS ----------------
function getDestPathForGlobal(filePath) {
  const rel = path.relative(globalSrc, filePath);
  return path.join(outputDir, rel);
}

function getDestPathForComponent(filePath) {
  const fp = normalize(filePath);
  const relAfterComponents = fp.split('/components/')[1];
  if (!relAfterComponents) return null;

  const [compName, ...rest] = relAfterComponents.split('/');
  const idx = rest.indexOf('images');
  if (idx === -1) return null;

  // Якщо це папка src всередині компонента (наприклад, src/components/Header/images/src)
  const filteredRest = rest.slice(idx + 1).filter((p) => p !== 'src');
  const inside = filteredRest.join('/');
  return path.join(outputDir, compName, inside);
}

function resolveOutputPath(filePath) {
  const fp = normalize(filePath);
  if (fp.startsWith(normalize(globalSrc))) return getDestPathForGlobal(fp);
  if (fp.includes('/components/') && fp.includes('/images/')) {
    return getDestPathForComponent(fp);
  }
  return null;
}

// ---------------- BUILD CONVERTERS ----------------
async function processRasterBuild(filePath, destDir, fileNameWithoutExt, ext) {
  const originalDest = path.join(destDir, `${fileNameWithoutExt}${ext}`);
  const webpDest = path.join(destDir, `${fileNameWithoutExt}.webp`);
  const avifDest = path.join(destDir, `${fileNameWithoutExt}.avif`);

  const originalNeedsCopy = !(await isUpToDate(filePath, originalDest));
  const webpNeedsGen = !(await isUpToDate(filePath, webpDest));
  const avifNeedsGen = !(await isUpToDate(filePath, avifDest));

  if (originalNeedsCopy) {
    await fsp.copyFile(filePath, originalDest);
    if (ext === '.png') {
      try {
        await runBin('pngquant', [
          '--quality',
          '65-80',
          '--ext',
          '.png',
          '--force',
          originalDest,
        ]);
        console.log('[PNG Quantized Build]', `${fileNameWithoutExt}${ext}`);
      } catch (e) {
        console.log('[Copied Raster Build]', `${fileNameWithoutExt}${ext}`);
      }
    } else {
      console.log('[Copied Raster Build]', `${fileNameWithoutExt}${ext}`);
    }
  }

  const conversions = [];

  if (webpNeedsGen) {
    conversions.push(
      runBin('cwebp', ['-q', '80', filePath, '-o', webpDest])
        .then(() => {
          console.log('[WebP Created]', `${fileNameWithoutExt}.webp`);
        })
        .catch((e) => {
          console.warn('[Warning] cwebp failed:', e.message);
        })
    );
  }

  if (avifNeedsGen) {
    conversions.push(
      runBin('avifenc', ['-s', '6', '-q', '50', filePath, avifDest])
        .then(() => {
          console.log('[AVIF Created]', `${fileNameWithoutExt}.avif`);
        })
        .catch((e) => {
          console.warn('[Warning] avifenc failed:', e.message);
        })
    );
  }

  if (conversions.length > 0) {
    await Promise.all(conversions);
  }
}

async function processSvgBuild(filePath, destDir, fileNameWithoutExt, ext) {
  const originalDest = path.join(destDir, `${fileNameWithoutExt}${ext}`);
  if (!(await isUpToDate(filePath, originalDest))) {
    await fsp.copyFile(filePath, originalDest);
    console.log('[SVG Copied Build]', path.basename(filePath));
  }
}

// ---------------- PROCESS FILE (DEV vs BUILD) ----------------
async function processFile(filePath, destPath) {
  const ext = path.extname(filePath).toLowerCase();
  const destDir = path.dirname(destPath);
  const fileNameWithoutExt = path.basename(filePath, ext);

  if (isExcluded(filePath)) return;

  // --- DEV MODE: ПРОСТЕ ТА НАДІЙНЕ КОПІЮВАННЯ ---
  if (isDev) {
    if (rasterExts.includes(ext) || svgExts.includes(ext)) {
      await ensureDir(destDir);
      const destOriginal = path.join(destDir, path.basename(filePath));

      if (!(await isUpToDate(filePath, destOriginal))) {
        await fsp.copyFile(filePath, destOriginal);
        console.log('[Copied Dev]', normalize(destOriginal));
      }
    }
    return;
  }

  // --- BUILD MODE: СИСТЕМНІ УТИЛІТИ (cwebp, avifenc, pngquant) ---
  if (!rasterExts.includes(ext) && !svgExts.includes(ext)) return;

  await ensureDir(destDir);

  if (rasterExts.includes(ext)) {
    await processRasterBuild(filePath, destDir, fileNameWithoutExt, ext);
  } else if (svgExts.includes(ext)) {
    await processSvgBuild(filePath, destDir, fileNameWithoutExt, ext);
  }
}

// ---------------- WALKER ----------------
async function walkDirAsync(dir, cb) {
  if (!(await fileExists(dir))) return;
  const entries = await fsp.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name === excludeFolder) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await walkDirAsync(full, cb);
    } else {
      await cb(full);
    }
  }
}

// ---------------- REMOVE FILES ----------------
async function removeOutputFiles(sourcePath) {
  const normalized = normalize(sourcePath);
  if (isExcluded(normalized)) return;

  const dest = resolveOutputPath(normalized);
  if (!dest) return;

  const ext = path.extname(dest).toLowerCase();
  const dir = path.dirname(dest);
  const base = path.basename(dest, path.extname(dest));

  const filesToRemove = [dest];
  if (rasterExts.includes(ext)) {
    filesToRemove.push(path.join(dir, `${base}.webp`), path.join(dir, `${base}.avif`));
  }

  for (const f of filesToRemove) {
    if (await fileExists(f)) {
      await fsp.unlink(f);
      console.log('[Removed File]', normalize(f));
    }
  }

  await clearEmptyDirsUpward(dir);
}

async function clearEmptyDirsUpward(dir) {
  try {
    if (!(await fileExists(dir))) return;

    const items = await fsp.readdir(dir);
    if (items.length > 0) return;

    await fsp.rmdir(dir);
    console.log('[Removed Empty Dir]', dir);

    const parent = path.dirname(dir);
    if (
      normalize(parent) !== normalize(devOutputDir) &&
      normalize(parent) !== normalize(buildOutputDir)
    ) {
      await clearEmptyDirsUpward(parent);
    }
  } catch (e) {
    if (['EPERM', 'EBUSY', 'ENOENT'].includes(e.code)) return;
    throw e;
  }
}

// ---------------- SCANNER HELPER ----------------
async function collectAllImageTasks() {
  const tasks = [];

  // 1. Глобальні картинки
  if (await fileExists(globalSrc)) {
    await walkDirAsync(globalSrc, async (fp) => {
      const dest = getDestPathForGlobal(fp);
      if (dest) tasks.push({ fp, dest });
    });
  }

  // 2. Картинки компонентів
  if (await fileExists(componentsDir)) {
    const comps = await fsp.readdir(componentsDir);
    for (const comp of comps) {
      const imgDir = path.join(componentsDir, comp, 'images');
      if (!(await fileExists(imgDir))) continue;
      await walkDirAsync(imgDir, async (fp) => {
        const dest = getDestPathForComponent(fp);
        if (dest) tasks.push({ fp, dest });
      });
    }
  }

  return tasks;
}

async function scanAndProcessAll() {
  const tasks = await collectAllImageTasks();
  const concurrency = isBuild ? BUILD_CONCURRENCY : DEV_CONCURRENCY;

  await runWithConcurrency(tasks, concurrency, async ({ fp, dest }) => {
    await processFile(fp, dest);
  });
}

// ---------------- MAIN ----------------
export async function runImageConvert(server) {
  console.log(`[ImageConvert] Start (${isBuild ? 'Build' : 'Dev'} mode)`);

  await ensureDir(outputDir);
  await scanAndProcessAll();

  console.log('[ImageConvert] Done');

  if (server && isInitialRun) {
    server.ws.send({ type: 'full-reload', path: '*' });
  }
  isInitialRun = false;
}

// ---------------- WATCHER ----------------
export function startImageWatcher(server) {
  if (isBuild) return; // У білді ворчер не потрібен

  const watchPaths = [globalSrc];
  if (fs.existsSync(componentsDir)) {
    watchPaths.push(componentsDir);
  }

  const watcher = chokidar.watch(watchPaths, {
    ignored: /sprite-src/,
    persistent: true,
    awaitWriteFinish: { stabilityThreshold: 200, pollInterval: 50 },
  });

  const pendingFiles = new Set();
  let processTimeout = null;

  const scheduleProcessing = async () => {
    if (pendingFiles.size === 0) return;
    const files = Array.from(pendingFiles);
    pendingFiles.clear();

    await runWithConcurrency(files, DEV_CONCURRENCY, async (fp) => {
      const dest = resolveOutputPath(fp);
      if (dest) await processFile(fp, dest);
    });

    if (!isInitialRun && server?.ws) {
      server.ws.send({ type: 'full-reload', path: '*' });
    }
  };

  watcher.on('all', (event, filePath) => {
    const fp = normalize(filePath);
    if (isExcluded(fp) || isGenerated(fp)) return;

    if (event === 'add' || event === 'change') {
      pendingFiles.add(fp);
      if (processTimeout) clearTimeout(processTimeout);
      processTimeout = setTimeout(scheduleProcessing, 50);
    }

    if (event === 'unlink') {
      removeOutputFiles(fp).then(() => {
        if (!isInitialRun && server?.ws) {
          server.ws.send({ type: 'full-reload', path: '*' });
        }
      });
    }
  });

  watcher.on('ready', () => console.log('[Image Watcher] Ready & Listening...'));
}
