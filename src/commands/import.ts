import { readdirSync, statSync, existsSync, writeFileSync, readFileSync, unlinkSync, mkdirSync, renameSync, rmdirSync } from 'fs';
import { execFileSync } from 'child_process';
import { createInterface } from 'readline/promises';
import { join, relative, dirname } from 'path';
import { cpus, totalmem, homedir } from 'os';
import type { BrainEngine } from '../core/engine.ts';
import { PostgresEngine } from '../core/postgres-engine.ts';
import { importFile } from '../core/import-file.ts';
import { loadConfig } from '../core/config.ts';
import { getFilenameNormalizationProposal } from '../core/slug-utils.ts';

interface PlannedRename {
  fromAbsolute: string;
  toAbsolute: string;
  fromRelative: string;
  toRelative: string;
}

function defaultWorkers(): number {
  const cpuCount = cpus().length;
  const memGB = totalmem() / (1024 ** 3);
  // Network-bound, so we can go higher than CPU count.
  // Cap by: DB pool (leave 2 for other queries), CPU, memory.
  const byPool = 8;
  const byCpu = Math.max(2, cpuCount);
  const byMem = Math.floor(memGB * 2);
  return Math.min(byPool, byCpu, byMem);
}

export async function runImport(engine: BrainEngine, args: string[]) {
  const noEmbed = args.includes('--no-embed');
  let fresh = args.includes('--fresh');
  const jsonOutput = args.includes('--json');
  const autoNormalizeFilenames = args.includes('--normalize-filenames');
  const disableNormalizePrompt = args.includes('--no-normalize-filenames');
  const workersIdx = args.indexOf('--workers');
  const workersArg = workersIdx !== -1 ? args[workersIdx + 1] : null;
  const workerCount = workersArg ? parseInt(workersArg, 10) : 1;
  // Find dir: first non-flag arg that isn't a value for --workers
  const flagValues = new Set<number>();
  if (workersIdx !== -1) flagValues.add(workersIdx + 1);
  const dir = args.find((a, i) => !a.startsWith('--') && !flagValues.has(i));

  if (!dir) {
    console.error('Usage: gbrain import <dir> [--no-embed] [--workers N] [--fresh] [--json] [--normalize-filenames] [--no-normalize-filenames]');
    process.exit(1);
  }
  const importDir = dir;

  let allFiles = collectMarkdownFiles(importDir);
  const normalizationApplied = await maybeNormalizeFilenames(
    importDir,
    allFiles,
    { autoApply: autoNormalizeFilenames, interactive: !disableNormalizePrompt && process.stdin.isTTY && process.stdout.isTTY },
  );
  if (normalizationApplied) {
    fresh = true;
    allFiles = collectMarkdownFiles(importDir);
  }
  console.log(`Found ${allFiles.length} markdown files`);

  // Resume from checkpoint if available
  const checkpointPath = join(homedir(), '.gbrain', 'import-checkpoint.json');
  let files = allFiles;
  let resumeIndex = 0;

  if (!fresh && existsSync(checkpointPath)) {
    try {
      const cp = JSON.parse(readFileSync(checkpointPath, 'utf-8'));
      if (cp.dir === importDir && cp.totalFiles === allFiles.length) {
        resumeIndex = cp.processedIndex;
        files = allFiles.slice(resumeIndex);
        console.log(`Resuming from checkpoint: skipping ${resumeIndex} already-processed files`);
      }
    } catch {
      // Invalid checkpoint, start fresh
    }
  }

  // Determine actual worker count
  const actualWorkers = workerCount > 1 ? workerCount : 1;
  if (actualWorkers > 1) {
    console.log(`Using ${actualWorkers} parallel workers`);
  }

  let imported = 0;
  let skipped = 0;
  let errors = 0;
  let processed = 0;
  let chunksCreated = 0;
  const importedSlugs: string[] = [];
  const errorCounts: Record<string, number> = {};
  const startTime = Date.now();

  function logProgress() {
    const elapsed = (Date.now() - startTime) / 1000;
    const rate = elapsed > 0 ? Math.round(processed / elapsed) : 0;
    const remaining = rate > 0 ? Math.round((files.length - processed) / rate) : 0;
    const pct = Math.round((processed / files.length) * 100);
    console.log(`[gbrain import] ${processed}/${files.length} (${pct}%) | ${rate} files/sec | imported: ${imported} | skipped: ${skipped} | errors: ${errors} | ETA: ${remaining}s`);
  }

  async function processFile(eng: BrainEngine, filePath: string) {
    const relativePath = relative(importDir, filePath);
    try {
      const result = await importFile(eng, filePath, relativePath, { noEmbed });
      if (result.status === 'imported') {
        imported++;
        chunksCreated += result.chunks;
        importedSlugs.push(result.slug);
      } else {
        skipped++;
        if (result.status === 'error') errors++;
        if (result.error && result.error !== 'unchanged') {
          console.error(`  Skipped ${relativePath}: ${result.error}`);
        }
      }
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      const errorKey = msg.replace(/"[^"]*"/g, '""');
      errorCounts[errorKey] = (errorCounts[errorKey] || 0) + 1;
      if (errorCounts[errorKey] <= 5) {
        console.error(`  Warning: skipped ${relativePath}: ${msg}`);
      } else if (errorCounts[errorKey] === 6) {
        console.error(`  (suppressing further "${errorKey.slice(0, 60)}..." errors)`);
      }
      errors++;
      skipped++;
    }
    processed++;
    if (processed % 100 === 0 || processed === files.length) {
      logProgress();
      // Save checkpoint every 100 files
      if (processed % 100 === 0) {
        try {
          const cpDir = join(homedir(), '.gbrain');
          if (!existsSync(cpDir)) mkdirSync(cpDir, { recursive: true });
          writeFileSync(checkpointPath, JSON.stringify({
            dir: importDir, totalFiles: allFiles.length, processedIndex: resumeIndex + processed,
            timestamp: new Date().toISOString(),
          }));
        } catch { /* non-fatal */ }
      }
    }
  }

  if (actualWorkers > 1) {
    // Parallel: create per-worker engine instances with small pool
    const config = loadConfig();
    if (!config?.database_url) throw new Error('No database_url configured. Run gbrain init first.');
    const workerEngines = await Promise.all(
      Array.from({ length: actualWorkers }, async () => {
        const eng = new PostgresEngine();
        await eng.connect({ database_url: config.database_url!, poolSize: 2 });
        return eng;
      })
    );

    const queue = [...files];
    await Promise.all(workerEngines.map(async (eng) => {
      while (queue.length > 0) {
        const file = queue.shift()!;
        await processFile(eng, file);
      }
    }));

    await Promise.all(workerEngines.map(e => e.disconnect()));
  } else {
    // Sequential: use the provided engine
    for (const filePath of files) {
      await processFile(engine, filePath);
    }
  }

  // Error summary
  for (const [err, count] of Object.entries(errorCounts)) {
    if (count > 5) {
      console.error(`  ${count} files failed: ${err.slice(0, 100)}`);
    }
  }

  // Clear checkpoint on successful completion
  if (existsSync(checkpointPath)) {
    try { unlinkSync(checkpointPath); } catch { /* non-fatal */ }
  }

  const totalTime = ((Date.now() - startTime) / 1000).toFixed(1);
  if (jsonOutput) {
    console.log(JSON.stringify({
      status: 'success', duration_s: parseFloat(totalTime),
      imported, skipped, errors, chunks: chunksCreated,
      total_files: allFiles.length,
    }));
  } else {
    console.log(`\nImport complete (${totalTime}s):`);
    console.log(`  ${imported} pages imported`);
    console.log(`  ${skipped} pages skipped (${skipped - errors} unchanged, ${errors} errors)`);
    console.log(`  ${chunksCreated} chunks created`);
  }

  // Log the ingest
  await engine.logIngest({
    source_type: 'directory',
    source_ref: importDir,
    pages_updated: importedSlugs,
    summary: `Imported ${imported} pages, ${skipped} skipped, ${chunksCreated} chunks`,
  });

  // Import → sync continuity: write sync checkpoint if this is a git repo
  try {
    if (existsSync(join(importDir, '.git'))) {
      const head = execFileSync('git', ['-C', importDir, 'rev-parse', 'HEAD'], { encoding: 'utf-8' }).trim();
      await engine.setConfig('sync.last_commit', head);
      await engine.setConfig('sync.last_run', new Date().toISOString());
      await engine.setConfig('sync.repo_path', importDir);
    }
  } catch {
    // Not a git repo or git not available, skip checkpoint
  }
}

function collectMarkdownFiles(dir: string): string[] {
  const files: string[] = [];

  function walk(d: string) {
    for (const entry of readdirSync(d)) {
      // Skip hidden dirs and .raw dirs
      if (entry.startsWith('.')) continue;

      const full = join(d, entry);
      const stat = statSync(full);

      if (stat.isDirectory()) {
        walk(full);
      } else if (entry.endsWith('.md')) {
        files.push(full);
      }
    }
  }

  walk(dir);
  return files.sort();
}

async function maybeNormalizeFilenames(
  rootDir: string,
  files: string[],
  opts: { autoApply: boolean; interactive: boolean },
): Promise<boolean> {
  const plan = buildRenamePlan(rootDir, files);

  if (plan.blocked.length > 0) {
    console.log(`Cannot normalize ${plan.blocked.length} path(s) automatically due to conflicts:`);
    for (const blocked of plan.blocked.slice(0, 10)) {
      console.log(`  ${blocked.fromRelative} -> ${blocked.toRelative} (${blocked.reason})`);
    }
    if (plan.blocked.length > 10) {
      console.log(`  ...and ${plan.blocked.length - 10} more`);
    }
  }

  if (plan.renames.length === 0) return false;

  if (opts.autoApply) {
    applyRenamePlan(rootDir, plan.renames);
    console.log(`Normalized ${plan.renames.length} filename(s) to match slug conventions before import.`);
    return true;
  }

  if (!opts.interactive) {
    console.log(`Found ${plan.renames.length} non-canonical filename(s). Re-run with --normalize-filenames to rename them automatically:`);
    printRenamePreview(plan.renames);
    return false;
  }

  console.log(`Found ${plan.renames.length} filename(s) that do not match the canonical slug conventions:`);
  printRenamePreview(plan.renames);
  console.log('This renames files on disk before import.');

  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = (await rl.question('Normalize these filenames now? [y/N] ')).trim().toLowerCase();
    if (answer === 'y' || answer === 'yes') {
      applyRenamePlan(rootDir, plan.renames);
      console.log(`Normalized ${plan.renames.length} filename(s) before import.`);
      return true;
    }
  } finally {
    rl.close();
  }

  console.log('Continuing without renaming. Existing paths will be imported as-is.');
  return false;
}

function buildRenamePlan(
  rootDir: string,
  files: string[],
): {
  renames: PlannedRename[];
  blocked: Array<PlannedRename & { reason: string }>;
} {
  const proposed: PlannedRename[] = [];
  for (const filePath of files) {
    const fromRelative = relative(rootDir, filePath);
    const proposal = getFilenameNormalizationProposal(fromRelative);
    if (!proposal) continue;
    proposed.push({
      fromAbsolute: filePath,
      toAbsolute: join(rootDir, ...proposal.toPath.split('/')),
      fromRelative: proposal.fromPath,
      toRelative: proposal.toPath,
    });
  }

  const grouped = new Map<string, PlannedRename[]>();
  for (const rename of proposed) {
    const key = rename.toAbsolute.toLowerCase();
    const list = grouped.get(key) || [];
    list.push(rename);
    grouped.set(key, list);
  }

  const renames: PlannedRename[] = [];
  const blocked: Array<PlannedRename & { reason: string }> = [];

  for (const group of grouped.values()) {
    if (group.length > 1) {
      for (const rename of group) {
        blocked.push({ ...rename, reason: 'normalizes to the same target as another file' });
      }
      continue;
    }

    const rename = group[0];
    if (existsSync(rename.toAbsolute) && !samePathIgnoringCase(rename.fromAbsolute, rename.toAbsolute)) {
      blocked.push({ ...rename, reason: 'target path already exists' });
      continue;
    }

    renames.push(rename);
  }

  renames.sort((a, b) => a.fromRelative.localeCompare(b.fromRelative));
  blocked.sort((a, b) => a.fromRelative.localeCompare(b.fromRelative));
  return { renames, blocked };
}

function printRenamePreview(renames: PlannedRename[]): void {
  for (const rename of renames.slice(0, 10)) {
    console.log(`  ${rename.fromRelative} -> ${rename.toRelative}`);
  }
  if (renames.length > 10) {
    console.log(`  ...and ${renames.length - 10} more`);
  }
}

function applyRenamePlan(rootDir: string, renames: PlannedRename[]): void {
  for (const rename of [...renames].sort((a, b) => b.fromRelative.length - a.fromRelative.length)) {
    mkdirSync(dirname(rename.toAbsolute), { recursive: true });
    renamePathSafely(rename.fromAbsolute, rename.toAbsolute);
    pruneEmptyParents(dirname(rename.fromAbsolute), rootDir);
  }
}

function renamePathSafely(fromPath: string, toPath: string): void {
  if (fromPath === toPath) return;

  if (samePathIgnoringCase(fromPath, toPath)) {
    const tmpPath = `${toPath}.gbrain-rename-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    renameSync(fromPath, tmpPath);
    renameSync(tmpPath, toPath);
    return;
  }

  renameSync(fromPath, toPath);
}

function pruneEmptyParents(startDir: string, rootDir: string): void {
  let current = startDir;
  while (current.startsWith(rootDir) && current !== rootDir) {
    try {
      rmdirSync(current);
    } catch {
      break;
    }
    current = dirname(current);
  }
}

function samePathIgnoringCase(left: string, right: string): boolean {
  return left.toLowerCase() === right.toLowerCase();
}
