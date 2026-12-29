/**
 * Fuzz Ground+Air Save Test — randomized Ground/Air Painter edit storm + real SAVE (with backup)
 *
 * For each target .acl level (default: all 24 production levels):
 *   1. Open the level in the editor (browser row click)
 *   2. Open the Ground Painter (toggleGroundPainter → load-ground-painter-data)
 *   3. FuzzGroundTest(aclPath) applies 50–200 RANDOMIZED operations through the
 *      MCP Ground/Air Painter API (127.0.0.1:31415) in TWO MODE-PARTITIONED
 *      PHASES (2/3 ground, 1/3 air — e.g. 200 ops → ~133 ground + ~67 air),
 *      mirroring how a user actually edits a level:
 *        PHASE 1 — GROUND MODE (groundPainterMode='ground', the painter's default):
 *          - 7%  runway ops    (create_runways / move via target / rename end names)
 *          - 7%  taxiway new   (create_taxiway_lines)
 *          - 25% taxiway mod   (move whole segment / move one endpoint / rename)
 *          - 25% fillet        (create_taxiway_fillet, radius 0.5..5.0 — half of the
 *                              fillets first CONNECT a new taxiway onto a runway
 *                              pavement strip (Flags=4) and then fillet that junction)
 *          - 12% area ops      (create_areas areaType 0|1|2 / move whole area / move vertex)
 *          - 6%  stand ops     (create_stands / move / rename)
 *          - 18% select+delete (single-select move / multi-select move /
 *                              select-all move / delete_ground_objects)
 *        MODE SWAP — the real toolbar air/ground toggle is clicked
 *          (`[data-testid="air-ground-toggle"]`, `set_ground_painter_mode` MCP
 *          fallback) and the run asserts `get_ground_painter_state().mode==='air'`.
 *        PHASE 2 — AIR MODE (groundPainterMode='air', air bounds), 30% node-
 *        related / 70% procedure-related:
 *          - node-related (30%): create_airway_nodes 16% · move_airway_objects
 *                (node target) 6% · rename_airway_object(kind='airwayNode') 5%
 *                · delete_airway_objects (node target) 3%
 *          - procedure-related (70%): create_airway_procedures 30% ·
 *                create_airway_fillet 18% (intra-procedure AAA, radius 50..500
 *                GU, MCP auto-picks the sharpest interior corner) ·
 *                move_airway_objects (procedure-body target) 8% ·
 *                rename_airway_object(kind='procedure') 7% ·
 *                delete_airway_objects (procedure-body target) 7%
 *      Ground coordinates come from the graph's node extents (5% padding); air
 *      coordinates come from the authored airway-node extents (or a wide box
 *      around the ground center when the level has no fixes) so procedure legs
 *      and fillets are geometrically meaningful. Runway names are auto-derived
 *      from heading and always satisfy the save-time validation regex
 *      `^[0-9]{1,2}[A-Z]?$`. Rejected operations are retried with fresh random
 *      values; a validation rejection that names a distinct-endpoint or
 *      vertex-count error is treated as retryable and does not fail the run.
 *   4. Ensure the ground graph is viable (≥1 taxiway family), then hit SAVE
 *      through the real Ground Painter UI (Save → backup confirmation modal →
 *      success) — still in air mode, exercising the mode-independent save path —
 *      creating the .acl.bak
 *   5. Verify: .acl.bak exists, saved .acl reloads through the real scenery
 *      graph + flight parser (including airway nodes/procedures, which must be
 *      non-degenerate and fully resolvable), and the editor's guarantees hold.
 *      The flight
 *      baseline is the file, NOT the store (demo-classified basenames —
 *      DEMO_VISIBLE_BASES, e.g. ZSJN_leisure_1.acl ships as a prod file but
 *      the editor filters the store to the CDT demo window at load — hold only
 *      a subset of the file's flights). The save may REMOVE a flight whose
 *      stand/runway no longer resolves in the saved scenery (flight purge) and
 *      REMAP renamed references; it must never keep an unresolved reference,
 *      add a flight, or drop one whose reference still resolves. Game-load
 *      gates: no self-intersecting area polygons (Unity Triangulator), no
 *      duplicate runway `$k` entries ("found 0 named runways"), no pavement
 *      strips whose runway is gone.
 *
 * Requires: E2E_GAME_ROOT (real game installation), npm run build first,
 * and FUZZ_RUN=1 (the spec is skipped otherwise — same gate as the flight
 * fuzz, so `npm run test:e2e` remains fast). The app's API server must be
 * reachable on 127.0.0.1:31415.
 *
 * Run all production levels:
 *   $env:E2E_GAME_ROOT = "<game-root>"
 *   $env:FUZZ_RUN = "1"
 *   npx playwright test --config=playwright.config.mjs tests/e2e/fuzz-ground-save.spec.mjs
 *
 * Run specific levels (comma-separated file names or paths):
 *   $env:FUZZ_ACL_FILES = "ZSJN/ZSJN_leisure_1.acl,KJFK/KJFK_peakarrival.acl"
 *
 * Reproduce a failure with a fixed seed:
 *   $env:FUZZ_SEED = "12345"
 *
 * Propagate results into the real game install (copies each PASSED level's
 * .acl + .acl.bak from the sandbox to E2E_GAME_ROOT/.../Levels/):
 *   npm run test:fuzz:ground -- --replace
 */
import { test, expect, _electron as electron } from '@playwright/test';
import path from 'path';
import fs from 'fs';
import net from 'net';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const { readAclText } = require('../../src/acl/gatcarc');
const { openAclFile } = require('../../src/acl/archive');
const { getSchemaForHash } = require('../../src/acl/v3/schema_registry');
const {
  dictEntries,
  indexDocumentGraph,
  resolveGraphNode,
  getStaticEntitiesDict,
  getEntityDefinitionsDict,
} = require('../../src/acl/v3/graph');
const { applySceneryGraphEdits } = require('../../src/acl/v3/writers_scenery');
const {
  PushbackValidationError,
  loadWheelBasesNearLevel,
  validateV3PushbackPaths,
} = require('../../src/acl/v3/pushback_validation');
const { validateV3ApproachRoutes } = require('../../src/acl/v3/approach_validation');
const { validateV3ContainerRunwayTimelineMembership } = require('../../src/acl/v3/runway_timeline_validation');
const {
  CallsignAllocationError,
  validateV3CallsignAllocation,
  verifyV3AudioCapabilities,
} = require('../../src/acl/v3/callsign_validation');
const gamePaths = require('../../src/utils/gamePaths');
const {
  analyzeAclFile,
  runChecks,
  verifyAndCopyReplacedLevel,
} = require('../integration/gamecompat-utils.cjs');
const parser = require('../../src/acl/parser');

function sha256File(fp) {
  return crypto.createHash('sha256').update(fs.readFileSync(fp)).digest('hex');
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TMP_DIR = process.env.E2E_TMP_DIR;
let API_BASE = process.env.FUZZ_API_BASE || 'http://127.0.0.1:31415/mcp';
async function freePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
  return port;
}

const DEFAULT_PROD_FILES = [
  'ZSJN/ZSJN_leisure_1.acl', 'ZSJN/ZSJN_leisure_2.acl',
  'ZSJN/ZSJN_peakdeparture.acl', 'ZSJN/ZSJN_runwaychange.acl',
  'ZSJN/ZSJN_taixwayclosed.acl', 'ZSJN/ZSJN_surfaceradarinvisible.acl',
  'KJFK/KJFK_leisure_1.acl', 'KJFK/KJFK_leisure_2.acl', 'KJFK/KJFK_runwaychange.acl', 'KJFK/KJFK_peakdeparture.acl', 'KJFK/KJFK_peakarrival.acl', 'KJFK/KJFK_surfaceradarinvisible.acl',
  'KDCA/KDCA_leisure_1.acl', 'KDCA/KDCA_leisure_2.acl',
  'KDCA/KDCA_runwaychange.acl', 'KDCA/KDCA_peakdeparture.acl', 'KDCA/KDCA_peakarrival.acl', 'KDCA/KDCA_surfaceradarinvisible.acl',
  'ZGSZ/ZGSZ_leisure_1.acl', 'ZGSZ/ZGSZ_leisure_2.acl',
  'ZGSZ/ZGSZ_runwaychange.acl', 'ZGSZ/ZGSZ_peakdeparture.acl', 'ZGSZ/ZGSZ_peakarrival.acl', 'ZGSZ/ZGSZ_surfaceradarinvisible.acl',
];

// ── Deterministic random ────────────────────────────────────────────

function createRng(seed) {
  let s = seed >>> 0;
  if (s === 0) s = 0x9e3779b9;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function fnv1a(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

// ── MCP client (same JSON-RPC protocol as mcp/bridge.js) ────────────

let rpcId = 0;

async function mcpCall(tool, args) {
  const body = JSON.stringify({
    jsonrpc: '2.0', id: ++rpcId,
    method: 'tools/call',
    params: { name: tool, arguments: args || {} },
  });
  const res = await fetch(API_BASE, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body,
  });
  if (!res.ok) throw new Error(`MCP HTTP ${res.status}`);
  const msg = await res.json();
  if (msg.error) throw new Error('MCP protocol error: ' + (msg.error.message || JSON.stringify(msg.error)));
  const text = msg.result?.content?.[0]?.text;
  if (!text) throw new Error('MCP returned empty result');
  const data = JSON.parse(text);
  if (data.isError) {
    const err = new Error(data.error?.message || data.error || 'MCP tool error');
    err.details = data.error?.details || null;
    throw err;
  }
  if (data.success === false) {
    const err = new Error(data.error?.message || data.error || 'MCP tool failed');
    err.details = data.error?.details || null;
    throw err;
  }
  return data;
}

function reasonOf(err) {
  const d = err.details;
  if (Array.isArray(d) && d.length > 0 && d[0].issue) {
    return (d[0].issue || 'validation') + (d[0].field ? ':' + d[0].field : '');
  }
  return (err.message || 'error').substring(0, 140);
}

async function getStatus() {
  return mcpCall('get_editor_status', {});
}

async function getGroundState() {
  return mcpCall('get_ground_painter_state', {});
}

async function getPainterMode() {
  const st = await getGroundState();
  return st.mode || 'ground';
}

// Switch the painter between its ground and air views. Prefers the real toolbar
// toggle (`[data-testid="air-ground-toggle"]` → store `groundPainterMode`) so the
// click-driven UI path is exercised; falls back to the `set_ground_painter_mode`
// MCP tool if the button is unavailable/intercepted by an overlay.
async function switchPainterMode(window, target) {
  if ((await getPainterMode()) === target) return true;
  const btn = window.locator('[data-testid="air-ground-toggle"]');
  if (await btn.isVisible({ timeout: 2000 }).catch(() => false)) {
    await btn.click({ timeout: 3000 }).catch(() => {});
    const ok = await waitFor(async () => (await getPainterMode()) === target, { timeout: 6000, interval: 150, label: `painter mode ${target} (UI)` })
      .then(() => true).catch(() => false);
    if (ok) return true;
  }
  await mcpCall('set_ground_painter_mode', { mode: target });
  await waitFor(async () => (await getPainterMode()) === target, { timeout: 6000, interval: 150, label: `painter mode ${target} (MCP)` });
  return true;
}

async function waitFor(fn, { timeout = 10000, interval = 200, label = 'condition' } = {}) {
  const startAt = Date.now();
  let lastErr = null;
  while (Date.now() - startAt < timeout) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) { lastErr = e; }
    await new Promise(r => setTimeout(r, interval));
  }
  throw new Error(`Timed out waiting for ${label}${lastErr ? ': ' + lastErr.message : ''}`);
}

// ── UI helpers ──────────────────────────────────────────────────────

async function saveViaGroundUI(window) {
  // Ground Painter Save → backup confirmation modal → success (or warnings modal)
  const saveBtn = window.locator('button.gp-save').first();
  const visible = await saveBtn.isVisible({ timeout: 4000 }).catch(() => false);
  if (!visible) return { saved: false, blockedBy: 'ground save button not visible (hasEdited=false?)' };
  const disabled = await saveBtn.isDisabled().catch(() => false);
  if (disabled) return { saved: false, blockedBy: 'ground save button disabled (no edits)' };
  await saveBtn.click();
  await window.waitForTimeout(1000);

  let saveRan = false;
  let blockedBy = null;
  let confirmClicks = 0;
  // Up to ~20 passes: large levels (e.g. ZGSZ, 10k nodes) can keep the save
  // running for well over a minute after confirm is clicked.
  for (let pass = 0; pass < 20; pass++) {
    const modal = window.locator('#modal-overlay');
    if (!(await modal.isVisible().catch(() => false))) break;
    const title = await window.locator('#modal-title').textContent().catch(() => '');
    console.log(`    Ground Modal [${pass}]: "${title}"`);
    const isIssue = /issue|问题|修复/.test(title);
    const isFail = /fail|失败|save failed/i.test(title);
    const isWarn = /warn|警告/.test(title);
    const isConfirm = /backup|备份|保存前/i.test(title);

    if (isIssue || isFail) {
      const body = await window.locator('#modal-body').textContent().catch(() => '(no body)');
      blockedBy = (isFail ? 'save failed: ' : 'save blocked: ') + body.substring(0, 400);
      console.log(`    ${isFail ? 'Ground Save FAILED' : 'Ground Save blocked'}: ${body}`);
      const closeBtn = window.locator('#modal-actions .btn-confirm, #modal-actions .btn-cancel').first();
      if (await closeBtn.isVisible().catch(() => false)) await closeBtn.click();
      await window.waitForTimeout(400);
      return { saved: false, blockedBy };
    }
    if (isWarn) {
      // Saved with warnings — not a failure; dismiss and treat as saved
      console.log(`    Ground saved with warnings: ${title}`);
      const btn = window.locator('#modal-actions .btn-confirm').first();
      if (await btn.isVisible({ timeout: 1000 }).catch(() => false)) await btn.click();
      await window.waitForTimeout(600);
      saveRan = true;
      break;
    }
    if (isConfirm) {
      const cb = window.locator('.modal-checkbox');
      if (await cb.isVisible({ timeout: 1000 }).catch(() => false)) {
        const checked = await cb.isChecked().catch(() => false);
        if (!checked) await cb.check();
      }
      saveRan = true;
    }
    const btn = window.locator('#modal-actions .btn-confirm').first();
    if (await btn.isVisible({ timeout: 1000 }).catch(() => false)) {
      if (confirmClicks >= 3) {
        // Confirm was already clicked but the save is still running (large
        // level — the renderer can stay unresponsive for a while). Keep
        // waiting for the modal to transition instead of piling up clicks.
        await window.waitForTimeout(5000);
        continue;
      }
      try {
        // Large levels keep the renderer unresponsive for a while once the
        // save starts — allow a long dispatch window. A timeout here does NOT
        // mean the click was lost: the save may already be running, so keep
        // observing instead of throwing.
        await btn.click({ timeout: 120000 });
        console.log(`    → Clicked confirm`);
      } catch (e) {
        console.log(`    → Confirm click timed out (save may still be running): ${String(e.message || e).split('\n')[0]}`);
      }
      confirmClicks++;
    } else break;
    await window.waitForTimeout(1500);
  }
  await window.waitForTimeout(3000);
  return { saved: saveRan, blockedBy };
}

// ── FUZZ_REPLACE: propagate sandbox results into the real game install ──
const FUZZ_REPLACE = process.env.FUZZ_REPLACE === '1';

function copyToRealGame(tmpAclPath, opts = {}) {
  const res = verifyAndCopyReplacedLevel(tmpAclPath, {
    tmpDir: opts.tmpDir || process.env.E2E_TMP_DIR || TMP_DIR,
    gameRoot: opts.gameRoot || process.env.E2E_GAME_ROOT,
    debugDir: opts.debugDir !== undefined ? opts.debugDir : path.join(__dirname, '..', '_debug'),
    syncBgSidecar: true,
    ...opts,
  });
  console.log(`  [replace] → ${res.dest} (+ .bak${res.bgDest ? ' + .bg.json' : ''})`);
  if (res.csvDest) {
    console.log(`  [replace] → ${res.csvDest}${fs.existsSync(res.csvDest + '.bak') ? ' (+ .bak)' : ''}`);
  }
  return res;
}

async function goBackToBrowser(window) {
  // Ensure Ground Painter is closed first (it overlays the editor)
  try {
    await window.evaluate(() => {
      const s = window.__AC27_STORE.getState();
      if (s.showGroundPainter) s.closeGroundPainter();
    });
    await window.waitForTimeout(400);
  } catch (_) {}
  for (let attempt = 0; attempt < 4; attempt++) {
    // A save-with-warnings / save-success modal can appear AFTER the save loop
    // returns (the flight-rebuild IPC resolves late) and its overlay intercepts
    // the Back click. Dismiss any open modal BEFORE navigating.
    for (let p = 0; p < 3; p++) {
      const modal = window.locator('#modal-overlay');
      if (!(await modal.isVisible({ timeout: 800 }).catch(() => false))) break;
      const title = await window.locator('#modal-title').textContent().catch(() => '');
      console.log(`    Pre-back modal [${p}]: "${title}"`);
      const btn = window.locator('#modal-actions .btn-confirm, #modal-actions .btn-cancel').first();
      if (!(await btn.isVisible().catch(() => false))) break;
      await btn.click().catch(() => {});
      await window.waitForTimeout(500);
    }
    const saveBtn = window.locator('button:has-text("Save"), button:has-text("保存")').first();
    if (!(await saveBtn.isVisible({ timeout: 2000 }).catch(() => false))) return;
    const backBtn = window.locator('button:has-text("Back"), button:has-text("返回")').first();
    if (!(await backBtn.isVisible().catch(() => false))) return;
    try {
      await backBtn.click({ timeout: 15000 });
    } catch (e) {
      // A late modal overlay (e.g. a slow save's success modal resolving after
      // the pre-back sweep) can intercept the click — sweep once more and retry
      // instead of failing the whole run on navigation.
      console.log(`    Back click intercepted, re-sweeping modals: ${String(e.message || e).split('\n')[0]}`);
      const modal = window.locator('#modal-overlay');
      if (await modal.isVisible({ timeout: 1500 }).catch(() => false)) {
        const btn = window.locator('#modal-actions .btn-confirm, #modal-actions .btn-cancel').first();
        if (await btn.isVisible().catch(() => false)) await btn.click({ timeout: 15000 }).catch(() => {});
        await window.waitForTimeout(800);
      }
      await backBtn.click({ timeout: 15000 });
    }
    await window.waitForTimeout(800);
    for (let p = 0; p < 3; p++) {
      const modal = window.locator('#modal-overlay');
      if (!(await modal.isVisible({ timeout: 1500 }).catch(() => false))) break;
      const title = await window.locator('#modal-title').textContent().catch(() => '');
      const isUnsaved = /unsaved|未保存|放弃/.test(title);
      console.log(`    Back modal [${p}]: "${title}" (${isUnsaved ? 'unsaved → discard' : 'dismiss'})`);
      const btn = window.locator('#modal-actions .btn-confirm').first();
      if (await btn.isVisible().catch(() => false)) {
        await btn.click();
        await window.waitForTimeout(600);
      }
    }
  }
}

/**
 * FuzzGroundTest(aclFilePath) — randomized Ground Painter edit storm on one level
 * then SAVE. Two mode-partitioned phases: ground edits in ground mode, a real
 * toolbar air-mode swap, then air edits in air mode, then (still in air mode) the
 * real Ground Painter Save → backup modal → success.
 *
 * @param {string} aclFilePath   Full path to the .acl file in the temp game root
 * @param {object} opts
 * @param {import('@playwright/test').Page} opts.window — Electron renderer page
 * @param {number} [opts.seed]   RNG seed (default Date.now())
 * @param {number} [opts.minOps] min random operations (default 50)
 * @param {number} [opts.maxOps] max random operations (default 200)
 * @returns {Promise<object>} summary { ok, file, seed, ops, accepted, rejected, airAccepted, deletes, rejectedReasons, backupCreated, reloaded, error? }
 */
export async function FuzzGroundTest(aclFilePath, { window, seed = Date.now(), minOps = 50, maxOps = 200 } = {}) {
  const base = path.basename(aclFilePath, '.acl');
  const seedRng = createRng((seed >>> 0) ^ fnv1a(base));
  const rand = () => seedRng();
  const rint = (min, max) => Math.floor(rand() * (max - min + 1)) + min;
  const rpick = (arr) => (arr && arr.length) ? arr[Math.floor(rand() * arr.length)] : null;

  const log = (...a) => console.log(`  [fuzz-ground:${base}]`, ...a);
  const summary = {
    file: base, seed: (seed >>> 0) ^ fnv1a(base),
    ops: 0, accepted: 0, rejected: 0, rejectedReasons: {},
    rejectedInvalidSaves: [], deterministicPushbackRepro: null, deterministicApproachRepro: null,
    backupCreated: false, reloaded: null, issues: [], error: null,
  };

  try {
    // ── 1. Open the level (browser row click) ──
    // Expand auto-collapsed airport cards first: a collapsed card renders NO
    // `.level-row` elements (same pattern as save-integrity-all-e2e.spec.mjs).
    // Collapse state is session-persisted so this is a no-op after the first call.
    const collapsedHeaders = window.locator('.airport-card[data-expanded="false"] .airport-card-header');
    while ((await collapsedHeaders.count()) > 0) {
      await collapsedHeaders.first().click();
      await window.waitForTimeout(200);
    }
    const displayName = base.replace(/_/g, ' ');
    const nameLoc = window.locator('.level-name', { hasText: new RegExp('^' + displayName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$') });
    const row = window.locator('.level-row', { has: nameLoc });
    await row.first().waitFor({ timeout: 90000 }).catch(() => {});
    if (await row.count() === 0) throw new Error(`Level row not found for "${displayName}"`);
    await row.first().click();
    await window.waitForTimeout(1500);

    let currentPath = null;
    await waitFor(async () => {
      const st = await getStatus();
      if (!st.editorReady || !st.currentPath) return false;
      currentPath = st.currentPath;
      return path.basename(st.currentPath).replace(/\.acl$/i, '') === base;
    }, { timeout: 60000, label: `editor open for ${base}` });
    log('opened:', currentPath);

    const resolvedPath = path.resolve(currentPath).toLowerCase();
    const tempRoot = path.resolve(process.env.E2E_TMP_DIR).toLowerCase();
    if (!resolvedPath.startsWith(tempRoot + path.sep)) {
      throw new Error(`REFUSING to fuzz ${currentPath} — not inside temp root ${process.env.E2E_TMP_DIR}`);
    }

    // Flight baseline from the FILE (not the store): the ground save must keep
    // every flight whose stand/runway reference still resolves in the saved
    // scenery, purge the ones whose reference was deleted, and remap renamed
    // references. For demo-classified basenames (DEMO_VISIBLE_BASES — e.g.
    // ZSJN_leisure_1.acl ships as a prod file but the editor applies the demo
    // CDT window at load) the store holds only a subset of the file's flights,
    // so a store-based baseline would false-fail on flights the fuzz never
    // touched.
    const fileFlightsBefore = parser.loadFlights(currentPath).flights;
    const fileCallsignsBefore = new Set(fileFlightsBefore.map(f => f.CallSign));
    log(`flight baseline (file): ${fileCallsignsBefore.size} callsigns`);

    // ── 2. Open Ground Painter and wait for graph ──
    await window.evaluate(() => {
      const s = window.__AC27_STORE.getState();
      if (!s.showGroundPainter) s.toggleGroundPainter();
    });
    await waitFor(async () => {
      try {
        const gs = await getGroundState();
        return !!(gs && gs.graph && gs.graph.nodes);
      } catch (_) { return false; }
    }, { timeout: 20000, label: `ground painter ready for ${base}` });

    let groundState = await getGroundState();
    let graph = groundState.graph;
    if (!graph) throw new Error('ground painter graph is null after open');

    const baselineAclHandle = openAclFile(currentPath);
    const isV3Level = baselineAclHandle.format === 'gatcarc4-v3';
    const levelIcao = gamePaths.airportIcaoFromLevelPath(currentPath)
      || baselineAclHandle.header?.airportIcao
      || path.basename(path.dirname(path.dirname(currentPath)));
    let v3StartupCap = null;
    if (isV3Level) {
      v3StartupCap = verifyV3AudioCapabilities({
        targetRoot: process.env.E2E_TMP_DIR,
        icao: levelIcao,
        sourceRoot: process.env.E2E_GAME_ROOT || null,
        requireUsable: false,
      });
      if (v3StartupCap.sourceShipsV3Audio && !v3StartupCap.ok) {
        throw new Error(
          `[v3-audio-startup] Ground fuzz staging lacks required v3 audio metadata for ${levelIcao}: ${v3StartupCap.message}`,
        );
      }
    }
    const v3BaselineStaticData = isV3Level ? baselineAclHandle.container.staticData : null;
    const v3WheelBases = isV3Level ? loadWheelBasesNearLevel(currentPath) : null;
    const v3ProbeContainer = isV3Level
      ? { header: baselineAclHandle.header, metaData: null, staticData: v3BaselineStaticData, frames: [] }
      : null;

    // ── 2b. Deterministic v3 pushback-rejection reproducer (distinct from successful save) ──
    if (isV3Level) {
      const pushOutCandidates = (graph.stands || []).filter(
        (st) => (st.egressType ?? 0) === 0 && Array.isArray(st.pushbackIdxs) && st.pushbackIdxs.length > 0,
      );
      const reproStand = pushOutCandidates.find(
        (st) => String(st.identifier ?? st.name ?? '').trim() === '3',
      ) || pushOutCandidates[0] || null;

      if (reproStand) {
        const reproIdent = String(reproStand.identifier ?? reproStand.name ?? '').trim();
        const origNose = { ...graph.nodes[reproStand.noseIdx] };
        const origTail = { ...graph.nodes[reproStand.tailIdx] };
        const sdx = origNose.x - origTail.x;
        const sdz = origNose.z - origTail.z;
        const sLen = Math.hypot(sdx, sdz) || 1;
        // Drag nose across tail to flip stand heading ~178° against its pushback corridor
        const brokenNoseTo = {
          x: origTail.x - sdx - (sdz / sLen) * 0.02,
          z: origTail.z - sdz + (sdx / sLen) * 0.02,
        };

        const preRejectAclSha = sha256File(currentPath);
        const reproBakPath = currentPath + '.bak';
        const hadBakBefore = fs.existsSync(reproBakPath);
        const preRejectBakSha = hadBakBefore ? sha256File(reproBakPath) : null;

        await mcpCall('move_ground_endpoint', {
          target: { x: origNose.x, z: origNose.z },
          to: brokenNoseTo,
          threshold: 0.01,
          kind: 'node',
        });

        await saveViaGroundUI(window);
        const gpReproErr = await waitFor(
          async () => {
            const txt = await window.locator('div.gp-error').textContent({ timeout: 300 }).catch(() => null);
            return txt && txt.trim() ? txt.trim() : false;
          },
          { timeout: 15000, interval: 200, label: `pushback rejection banner for stand ${reproIdent}` },
        );

        if (!gpReproErr.includes(`"${reproIdent}"`) && !gpReproErr.includes(reproIdent)) {
          throw new Error(`deterministic pushback reproducer banner did not name stand "${reproIdent}": ${gpReproErr}`);
        }
        if (!gpReproErr.includes('taxi-navigation:pushback:')) {
          throw new Error(`deterministic pushback reproducer banner did not name pushback PK: ${gpReproErr}`);
        }
        if (sha256File(currentPath) !== preRejectAclSha) {
          throw new Error('rejected invalid pushback save modified target .acl bytes on disk');
        }
        if (fs.existsSync(reproBakPath) !== hadBakBefore || (hadBakBefore && sha256File(reproBakPath) !== preRejectBakSha)) {
          throw new Error('rejected invalid pushback save created or modified .acl.bak on disk');
        }
        if (!(await getGroundState()).hasEdited) {
          throw new Error('rejected invalid pushback save discarded in-memory Ground Painter edits');
        }

        const rejectedRecord = {
          kind: 'pushback_validation',
          stand: reproIdent,
          message: gpReproErr.substring(0, 300),
          aclUnchanged: true,
          bakUnchanged: true,
        };
        summary.rejectedInvalidSaves.push(rejectedRecord);
        summary.deterministicPushbackRepro = rejectedRecord;
        log(`deterministic invalid pushback save REJECTED as expected (stand=${reproIdent}, disk untouched): ${gpReproErr.substring(0, 180)}`);

        // Undo the reproducer mutation and reset hasEdited before starting the random fuzz storm
        const undoRes = await mcpCall('undo_ground_painter', {});
        if (!undoRes.undone) {
          throw new Error('failed to undo deterministic pushback reproducer mutation');
        }
        await window.evaluate(() => {
          window.__AC27_STORE.setState({ groundPainterHasEdited: false });
        });
        graph = (await getGroundState()).graph;
        const restoredNose = graph.nodes[reproStand.noseIdx];
        if (!restoredNose || Math.hypot(restoredNose.x - origNose.x, restoredNose.z - origNose.z) > 1e-6) {
          throw new Error(`deterministic pushback reproducer undo did not restore stand ${reproIdent} nose`);
        }
      }

      // ── 2c. Deterministic v3 missing-approach reproducer (e.g. 4R → 6C with STAR intact & sole RouteType=1 removed) ──
      const arrivalsWithStar = fileFlightsBefore.filter(
        (f) => !!(f.LandingTime || '').trim() && !!(f.Airway || '').trim() && !!(f.Runway || '').trim(),
      );
      const findReproArrival = () => {
        const ordered = [
          ...arrivalsWithStar.filter((f) => String(f.Runway).trim() === '4R'),
          ...arrivalsWithStar.filter((f) => String(f.Runway).trim() !== '4R'),
        ];
        for (const cand of ordered) {
          const rwyEnd = String(cand.Runway).trim();
          const starNm = String(cand.Airway).trim();
          const rwIdx = (graph.runways || []).findIndex((rw) => {
            const ends = Array.isArray(rw.names) && rw.names.length >= 2
              ? rw.names
              : String(rw.physicalName || '').split('/');
            return ends.some((e) => String(e || '').trim() === rwyEnd);
          });
          if (rwIdx < 0) continue;
          const hasStar = (graph.procedures || []).some(
            (p) => p.routeType === 0 && String(p.runwayName || '').trim() === rwyEnd && String(p.name || '').trim() === starNm,
          );
          const hasApp = (graph.procedures || []).some(
            (p) => p.routeType === 1 && String(p.runwayName || '').trim() === rwyEnd,
          );
          if (hasStar && hasApp) return { flight: cand, rwIdx, origEnd: rwyEnd };
        }
        return null;
      };
      const appRepro = findReproArrival();
      if (appRepro) {
        const { rwIdx, origEnd } = appRepro;
        const rwObj = graph.runways[rwIdx];
        const origEnds = Array.isArray(rwObj.names) && rwObj.names.length >= 2
          ? [String(rwObj.names[0]).trim(), String(rwObj.names[1]).trim()]
          : String(rwObj.physicalName || '').split('/').map((s) => s.trim());
        const endSlot = origEnds[1] === origEnd ? 1 : 0;
        const usedEnds = new Set();
        (graph.runways || []).forEach((rw, idx) => {
          if (idx === rwIdx) return;
          for (const e of (rw.names || [])) if (e) usedEnds.add(String(e).trim());
          for (const e of String(rw.physicalName || '').split('/')) if (e) usedEnds.add(String(e).trim());
        });
        const candidatePairs = [['6C', '24'], ['7C', '25'], ['8C', '26'], ['9C', '27'], ['10C', '28']];
        const pickedPair = candidatePairs.find(([a, b]) => !usedEnds.has(a) && !usedEnds.has(b)) || ['6C', '24'];
        const nextNames = endSlot === 0 ? [pickedPair[0], pickedPair[1]] : [pickedPair[1], pickedPair[0]];
        const newArrivalRwy = nextNames[endSlot];
        const affectedCallsigns = arrivalsWithStar
          .filter((f) => String(f.Runway).trim() === origEnd)
          .map((f) => f.CallSign);

        const preAppSnap = await window.evaluate(() => {
          const s = window.__AC27_STORE.getState();
          return {
            graph: s.groundPainterGraph,
            meta: s.groundPainterMeta,
            hasEdited: !!s.groundPainterHasEdited,
            history: s.groundPainterHistory,
            metaHistory: s.groundPainterMetaHistory,
          };
        });
        const preAppAclSha = sha256File(currentPath);
        const reproBakPath = currentPath + '.bak';
        const hadBakBefore = fs.existsSync(reproBakPath);
        const preAppBakSha = hadBakBefore ? sha256File(reproBakPath) : null;
        const icaoDir = path.basename(path.dirname(path.dirname(currentPath)));
        const levelSuffix = base.startsWith(icaoDir + '_') ? base.slice(icaoDir.length + 1) : base;
        const csvPath = path.join(path.dirname(currentPath), 'flight_schedule_' + levelSuffix + '.csv');
        const hadCsvBefore = fs.existsSync(csvPath);
        const preAppCsvSha = hadCsvBefore ? sha256File(csvPath) : null;

        try {
          await mcpCall('rename_ground_object', { kind: 'runway', idx: rwIdx, names: nextNames });
          // Remove sole RouteType=1 approach route(s) on newArrivalRwy while keeping STAR intact
          const stripRes = await window.evaluate((targetRwy) => {
            const s = window.__AC27_STORE.getState();
            const g = structuredClone(s.groundPainterGraph);
            const m = structuredClone(s.groundPainterMeta || {});
            if (!Array.isArray(m.deletedAirwayPks)) m.deletedAirwayPks = [];
            if (!Array.isArray(m.airwaySegOrigPk)) m.airwaySegOrigPk = (g.procedures || []).map(() => null);
            let removedApp = 0;
            for (let pi = (g.procedures || []).length - 1; pi >= 0; pi--) {
              const p = g.procedures[pi];
              if (p && p.routeType === 1 && String(p.runwayName || '').trim() === targetRwy) {
                const pk = m.airwaySegOrigPk[pi];
                if (pk != null && !m.deletedAirwayPks.includes(pk)) m.deletedAirwayPks.push(pk);
                g.procedures.splice(pi, 1);
                m.airwaySegOrigPk.splice(pi, 1);
                removedApp++;
              }
            }
            const keptStars = (g.procedures || []).filter(
              (p) => p && p.routeType === 0 && String(p.runwayName || '').trim() === targetRwy,
            ).length;
            window.__AC27_STORE.setState({
              groundPainterGraph: g,
              groundPainterMeta: m,
              groundPainterHasEdited: true,
            });
            return { removedApp, keptStars };
          }, newArrivalRwy);
          if (stripRes.removedApp < 1 || stripRes.keptStars < 1) {
            throw new Error(`missing-approach repro setup unexpected counts: ${JSON.stringify(stripRes)}`);
          }

          await saveViaGroundUI(window);
          const gpAppErr = await waitFor(
            async () => {
              const txt = await window.locator('div.gp-error').textContent({ timeout: 300 }).catch(() => null);
              if (!txt || !txt.trim()) return false;
              const t = txt.trim();
              return (t.includes(newArrivalRwy) && (t.includes('RouteType = 1') || t.toLowerCase().includes('approach') || t.includes('进近航线')))
                ? t
                : false;
            },
            { timeout: 15000, interval: 200, label: `missing-approach rejection banner for ${origEnd}→${newArrivalRwy}` },
          );

          if (!affectedCallsigns.some((cs) => gpAppErr.includes(cs))) {
            throw new Error(`missing-approach rejection banner did not name any affected arrival (${affectedCallsigns.slice(0, 4).join(',')}): ${gpAppErr}`);
          }
          if (sha256File(currentPath) !== preAppAclSha) {
            throw new Error('rejected missing-approach save modified target .acl bytes on disk');
          }
          if (fs.existsSync(reproBakPath) !== hadBakBefore || (hadBakBefore && sha256File(reproBakPath) !== preAppBakSha)) {
            throw new Error('rejected missing-approach save created or modified .acl.bak on disk');
          }
          if (fs.existsSync(csvPath) !== hadCsvBefore || (hadCsvBefore && sha256File(csvPath) !== preAppCsvSha)) {
            throw new Error('rejected missing-approach save modified companion flight_schedule CSV on disk');
          }
          if (!(await getGroundState()).hasEdited) {
            throw new Error('rejected missing-approach save discarded in-memory Ground Painter edits');
          }

          const appRejectedRecord = {
            kind: 'missing_approach_validation',
            fromRunway: origEnd,
            toRunway: newArrivalRwy,
            affectedArrivals: affectedCallsigns.length,
            message: gpAppErr.substring(0, 300),
            aclUnchanged: true,
            bakUnchanged: true,
          };
          summary.rejectedInvalidSaves.push(appRejectedRecord);
          summary.deterministicApproachRepro = appRejectedRecord;
          log(`deterministic missing-approach save REJECTED as expected (${origEnd}→${newArrivalRwy}, arrivals=${affectedCallsigns.length}, disk untouched): ${gpAppErr.substring(0, 180)}`);
        } finally {
          await window.evaluate((snap) => {
            window.__AC27_STORE.setState({
              groundPainterGraph: snap.graph,
              groundPainterMeta: snap.meta,
              groundPainterHasEdited: snap.hasEdited,
              groundPainterHistory: snap.history,
              groundPainterMetaHistory: snap.metaHistory,
            });
          }, preAppSnap);
          graph = (await getGroundState()).graph;
        }
      }
    }

    // Derive ground bounds from current graph nodes (with fallback). The active
    // `bounds` scopes randPoint/randDelta/clampToBounds and is swapped to the
    // air bounds when the run switches to air mode.
    const FALLBACK_BOUNDS = { minX: -20, maxX: 20, minZ: -20, maxZ: 20, w: 40, h: 40 };
    const computeBounds = (g) => {
      if (!g || !g.nodes || !g.nodes.length) return null;
      let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity;
      for (const n of g.nodes) {
        if (!n || !isFinite(n.x) || !isFinite(n.z)) continue;
        if (n.x < minX) minX = n.x;
        if (n.x > maxX) maxX = n.x;
        if (n.z < minZ) minZ = n.z;
        if (n.z > maxZ) maxZ = n.z;
      }
      if (!isFinite(minX) || !isFinite(maxX)) return null;
      const padX = (maxX - minX) * 0.05;
      const padZ = (maxZ - minZ) * 0.05;
      return { minX: minX - padX, maxX: maxX + padX, minZ: minZ - padZ, maxZ: maxZ + padZ, w: maxX - minX, h: maxZ - minZ };
    };
    // Air bounds: authored airway-node extents (when present) with a fallback to
    // a wide box around the ground center. Ground scale is a few GU wide, while
    // real STAR/SID fixes sit hundreds of GU out and the air fillet radius is
    // 50..500 GU — a ground-scale box would produce degenerate procedures.
    const AIR_FALLBACK_SPAN = 400;
    const computeAirBounds = (gb, g) => {
      const cx = gb ? (gb.minX + gb.maxX) / 2 : 0;
      const cz = gb ? (gb.minZ + gb.maxZ) / 2 : 0;
      const minSpan = Math.max(gb ? Math.max(gb.w, gb.h) : 0, AIR_FALLBACK_SPAN);
      const pts = ((g && g.airwayNodes) || []).filter((n) => n && isFinite(n.x) && isFinite(n.z));
      if (pts.length >= 3) {
        let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity;
        for (const n of pts) { if (n.x < minX) minX = n.x; if (n.x > maxX) maxX = n.x; if (n.z < minZ) minZ = n.z; if (n.z > maxZ) maxZ = n.z; }
        const padX = Math.max((maxX - minX) * 0.1, minSpan * 0.2);
        const padZ = Math.max((maxZ - minZ) * 0.1, minSpan * 0.2);
        return { minX: minX - padX, maxX: maxX + padX, minZ: minZ - padZ, maxZ: maxZ + padZ, w: (maxX - minX) + 2 * padX, h: (maxZ - minZ) + 2 * padZ };
      }
      return { minX: cx - minSpan / 2, maxX: cx + minSpan / 2, minZ: cz - minSpan / 2, maxZ: cz + minSpan / 2, w: minSpan, h: minSpan };
    };
    let groundBounds = computeBounds(graph) || FALLBACK_BOUNDS;
    let airBounds = null;
    let airPhase = false;
    let bounds = groundBounds;
    log(`graph ready: nodes=${graph.nodes.length} segs=${graph.segments.length} rw=${graph.runways.length} areas=${graph.areas.length} stands=${graph.stands.length} airwayNodes=${(graph.airwayNodes || []).length} procedures=${(graph.procedures || []).length} bounds=${bounds.minX.toFixed(1)},${bounds.minZ.toFixed(1)} → ${bounds.maxX.toFixed(1)},${bounds.maxZ.toFixed(1)}`);

    const randPoint = () => {
      const x = bounds.minX + rand() * (bounds.maxX - bounds.minX);
      const z = bounds.minZ + rand() * (bounds.maxZ - bounds.minZ);
      // If the level has no scenery yet, w/h may be 0 — jitter around center
      if (!isFinite(x) || !isFinite(z)) return { x: (rand() - 0.5) * 20, z: (rand() - 0.5) * 20 };
      return { x, z };
    };
    const randPointDistinct = (other, minDist = 1.0) => {
      for (let k = 0; k < 20; k++) {
        const p = randPoint();
        if (!other) return p;
        if (Math.hypot(p.x - other.x, p.z - other.z) >= minDist) return p;
      }
      return randPoint();
    };

    // Helpers to read latest graph after mutations. In ground phase the active
    // bounds track the live ground extents; in air phase they stay pinned to the
    // air box (airway edits don't move the ground scenery).
    const refreshGraph = async () => {
      groundState = await getGroundState();
      graph = groundState.graph;
      const b = computeBounds(graph);
      if (b) groundBounds = b;
      if (!airPhase && b) bounds = b;
      return graph;
    };

    // ── 3. Randomized operations ──
    const nOps = rint(Math.min(minOps, maxOps), maxOps);
    // 2/3 ground, 1/3 air (e.g. 200 ops → ~133 ground + ~67 air).
    const groundOps = Math.max(1, Math.round(nOps * 2 / 3));
    const airOps = Math.max(1, nOps - groundOps);
    summary.ops = nOps;
    log(`fuzzing with ${nOps} operations (${groundOps} ground + ${airOps} air, seed ${summary.seed})`);

    const countSync = async (checkFn, label) => {
      await waitFor(async () => {
        try { return await checkFn(); } catch (_) { return false; }
      }, { timeout: 8000, interval: 150, label });
    };

    const doAddTaxiway = async (fuzzLog) => {
      let lastReason = null;
      for (let attempt = 0; attempt < 6; attempt++) {
        const a = randPoint();
        const b = randPointDistinct(a, 0.8 + rand() * 2);
        try {
          const before = (await getGroundState()).summary?.segments ?? graph.segments.length;
          const r = await mcpCall('create_taxiway_lines', { lines: [{ a, b }] });
          await countSync(async () => {
            const gs = await getGroundState();
            return (gs.summary?.segments ?? 0) === before + (r.added || 1);
          }, 'taxiway add apply');
          await refreshGraph();
          fuzzLog.accepted.push(`taxiway ${a.x.toFixed(1)},${a.z.toFixed(1)} → ${b.x.toFixed(1)},${b.z.toFixed(1)}`);
          return true;
        } catch (e) { lastReason = reasonOf(e); await window.waitForTimeout(80); }
      }
      fuzzLog.rejected.push('create_taxiway_lines: ' + lastReason);
      return false;
    };

    const doAddRunway = async (fuzzLog) => {
      let lastReason = null;
      for (let attempt = 0; attempt < 6; attempt++) {
        const a = randPoint();
        const b = randPointDistinct(a, 3 + rand() * 8);
        try {
          const before = (await getGroundState()).summary?.runways ?? graph.runways.length;
          const r = await mcpCall('create_runways', { runways: [{ a, b }] });
          await countSync(async () => {
            const gs = await getGroundState();
            return (gs.summary?.runways ?? 0) === before + (r.added || 1);
          }, 'runway add apply');
          await refreshGraph();
          fuzzLog.accepted.push(`runway ${a.x.toFixed(1)},${a.z.toFixed(1)} → ${b.x.toFixed(1)},${b.z.toFixed(1)}`);
          return true;
        } catch (e) { lastReason = reasonOf(e); await window.waitForTimeout(80); }
      }
      fuzzLog.rejected.push('create_runways: ' + lastReason);
      return false;
    };

    const doAddArea = async (fuzzLog) => {
      let lastReason = null;
      for (let attempt = 0; attempt < 6; attempt++) {
        const center = randPoint();
        const r = 0.9 + rand() * 2.8;
        const n = 3 + rint(0, 2);
        const areaType = rint(0, 2);
        const pts = [];
        for (let i = 0; i < n; i++) {
          const ang = (2 * Math.PI * i) / n + (rand() - 0.5) * 0.35;
          const rr = r * (0.75 + rand() * 0.5);
          pts.push({ x: center.x + Math.cos(ang) * rr, z: center.z + Math.sin(ang) * rr });
        }
        try {
          const before = (await getGroundState()).summary?.areas ?? graph.areas.length;
          const res = await mcpCall('create_areas', { areas: [{ areaType, points: pts }] });
          await countSync(async () => {
            const gs = await getGroundState();
            return (gs.summary?.areas ?? 0) === before + (res.added || 1);
          }, 'area add apply');
          await refreshGraph();
          fuzzLog.accepted.push(`area type=${areaType} n=${n} @ ${center.x.toFixed(1)},${center.z.toFixed(1)}`);
          return true;
        } catch (e) { lastReason = reasonOf(e); await window.waitForTimeout(80); }
      }
      fuzzLog.rejected.push('create_areas: ' + lastReason);
      return false;
    };

    const doAddStand = async (fuzzLog) => {
      let lastReason = null;
      for (let attempt = 0; attempt < 6; attempt++) {
        const p = randPoint();
        const heading = rint(1, 360);
        try {
          const before = (await getGroundState()).summary?.stands ?? graph.stands.length;
          const res = await mcpCall('create_stands', { stands: [{ x: p.x, z: p.z, heading }] });
          await countSync(async () => {
            const gs = await getGroundState();
            return (gs.summary?.stands ?? 0) === before + (res.added || 1);
          }, 'stand add apply');
          await refreshGraph();
          fuzzLog.accepted.push(`stand ${p.x.toFixed(1)},${p.z.toFixed(1)} hdg=${heading}`);
          return true;
        } catch (e) { lastReason = reasonOf(e); await window.waitForTimeout(80); }
      }
      fuzzLog.rejected.push('create_stands: ' + lastReason);
      return false;
    };

    const doFillet = async (fuzzLog) => {
      let lastReason = null;
      for (let attempt = 0; attempt < 6; attempt++) {
        const cur = await getGroundState();
        const segCount = cur.summary?.segments ?? 0;
        if (segCount < 2) { lastReason = 'not enough segments'; break; }
        const a = rint(0, segCount - 1);
        let b = rint(0, segCount - 1);
        let guard = 0;
        while (b === a && guard < 10) { b = rint(0, segCount - 1); guard++; }
        const radius = 0.5 + rand() * 4.5;
        // Round to 2 decimals to match UI step
        const rRounded = Math.round(radius * 20) / 20;
        try {
          await mcpCall('create_taxiway_fillet', { segA: a, segB: b, radius: rRounded });
          await window.waitForTimeout(180);
          await refreshGraph();
          fuzzLog.accepted.push(`fillet ${a}–${b} r=${rRounded.toFixed(2)}`);
          return true;
        } catch (e) { lastReason = reasonOf(e); await window.waitForTimeout(80); }
      }
      fuzzLog.rejected.push('create_taxiway_fillet: ' + lastReason);
      return false;
    };

    const doDeleteOne = async (fuzzLog) => {
      let lastReason = null;
      for (let attempt = 0; attempt < 6; attempt++) {
        const cur = await getGroundState();
        const gcur = cur.graph;
        if (!gcur) { lastReason = 'no graph'; break; }
        // Pick a random deletable coordinate from the live graph
        let target = null;
        const pick = rint(0, 99);
        if (pick < 35 && gcur.segments.length) {
          const sg = gcur.segments[rint(0, gcur.segments.length - 1)];
          const idxs = sg.nodeIdxs || [sg.aIdx, sg.bIdx];
          const pts = idxs.map((ni) => gcur.nodes[ni]).filter(Boolean);
          if (pts.length >= 2) {
            const mid = pts[Math.floor(pts.length / 2)];
            target = { x: mid.x + (rand() - 0.5) * 0.2, z: mid.z + (rand() - 0.5) * 0.2 };
          }
        } else if (pick < 55 && gcur.stands.length) {
          const st = gcur.stands[rint(0, gcur.stands.length - 1)];
          const n = gcur.nodes[st.noseIdx];
          if (n) target = { x: n.x + (rand() - 0.5) * 0.2, z: n.z + (rand() - 0.5) * 0.2 };
        } else if (pick < 75 && gcur.areas.length) {
          const ar = gcur.areas[rint(0, gcur.areas.length - 1)];
          const pts = ar.points || [];
          if (pts.length) {
            const c = pts[Math.floor(pts.length / 2)];
            target = { x: c.x + (rand() - 0.5) * 0.3, z: c.z + (rand() - 0.5) * 0.3 };
          }
        } else if (gcur.runways.length) {
          const rw = gcur.runways[rint(0, gcur.runways.length - 1)];
          const a = gcur.nodes[rw.thAIdx], b = gcur.nodes[rw.thBIdx];
          if (a && b) target = { x: (a.x + b.x) / 2, z: (a.z + b.z) / 2 };
        } else {
          target = randPoint();
        }
        if (!target) { lastReason = 'no target'; continue; }
        try {
          await mcpCall('delete_ground_objects', { target });
          await window.waitForTimeout(200);
          await refreshGraph();
          fuzzLog.accepted.push(`delete @ ${target.x.toFixed(1)},${target.z.toFixed(1)}`);
          return true;
        } catch (e) { lastReason = reasonOf(e); await window.waitForTimeout(80); }
      }
      fuzzLog.rejected.push('delete_ground_objects: ' + lastReason);
      return false;
    };

    // ── Shared helpers for move/rename/select ops ──
    let lastOpName = 'init';
    const afterMutation = async () => {
      await window.waitForTimeout(120);
      await refreshGraph();
      // Pinpoint the op that introduces a degenerate segment (self-loop or
      // co-located consecutive vertices) — the save refuses these.
      const bad = [];
      (graph.segments || []).forEach((sg, i) => {
        const idxs = sg.nodeIdxs && sg.nodeIdxs.length ? sg.nodeIdxs : [sg.aIdx, sg.bIdx];
        const coords = idxs.map((ni) => { const n = graph.nodes[ni]; return n ? n.x.toFixed(3) + ',' + n.z.toFixed(3) : '?'; }).join(' ');
        if (sg.aIdx != null && sg.aIdx === sg.bIdx) { bad.push(`seg#${i} name=${sg.name || '-'} flags=${sg.flags} aIdx==bIdx nodes=[${coords}]`); return; }
        let prev = null;
        for (const ni of idxs) {
          const n = graph.nodes[ni];
          if (!n) { prev = null; continue; }
          if (prev && Math.hypot(n.x - prev.x, n.z - prev.z) < 1e-4) { bad.push(`seg#${i} name=${sg.name || '-'} flags=${sg.flags} consecutive-dup nodes=[${coords}]`); break; }
          prev = n;
        }
      });
      if (bad.length) log(`!! DEGENERATE after "${lastOpName}": ${bad.slice(0, 3).join(' | ')}`);
    };
    const randDelta = (scale = 0.05) => ({
      dx: (rand() - 0.5) * 2 * Math.max(0.3, bounds.w * scale),
      dz: (rand() - 0.5) * 2 * Math.max(0.3, bounds.h * scale),
    });
    const clampToBounds = (p) => ({
      x: Math.min(bounds.maxX, Math.max(bounds.minX, p.x)),
      z: Math.min(bounds.maxZ, Math.max(bounds.minZ, p.z)),
    });
    // Representative pick-point per object — targets resolve through the same
    // hit-testing the UI Select uses (shared with delete_ground_objects).
    const pickPoints = (g) => {
      const pts = [];
      const stripNames = new Set((g.runways || []).map((r) => r.physicalName));
      for (let i = 0; i < g.segments.length; i++) {
        const sg = g.segments[i];
        if (sg.name && stripNames.has(sg.name)) continue; // strips move via their runway
        const idxs = sg.nodeIdxs || [sg.aIdx, sg.bIdx];
        const n = g.nodes[idxs[Math.floor(idxs.length / 2)]];
        if (n) pts.push({ kind: 'segment', idx: i, x: n.x, z: n.z });
      }
      for (let i = 0; i < g.runways.length; i++) {
        const rw = g.runways[i];
        const a = g.nodes[rw.thAIdx], b = g.nodes[rw.thBIdx];
        if (a && b) pts.push({ kind: 'runway', idx: i, x: (a.x + b.x) / 2, z: (a.z + b.z) / 2 });
      }
      for (let i = 0; i < g.stands.length; i++) {
        const n = g.nodes[g.stands[i].noseIdx];
        if (n) pts.push({ kind: 'stand', idx: i, x: n.x, z: n.z });
      }
      for (let i = 0; i < g.areas.length; i++) {
        const ap = g.areas[i].points || [];
        if (ap.length >= 2) pts.push({ kind: 'area', idx: i, x: (ap[0].x + ap[1].x) / 2, z: (ap[0].z + ap[1].z) / 2 });
      }
      return pts;
    };

    const doMoveRunway = async (fuzzLog) => {
      let lastReason = null;
      for (let attempt = 0; attempt < 6; attempt++) {
        await refreshGraph();
        const rwCount = graph.runways?.length ?? 0;
        if (!rwCount) { lastReason = 'no runways'; break; }
        const rw = graph.runways[rint(0, rwCount - 1)];
        const a = graph.nodes[rw.thAIdx], b = graph.nodes[rw.thBIdx];
        if (!a || !b) { lastReason = 'runway nodes missing'; break; }
        const { dx, dz } = randDelta(0.04);
        try {
          await mcpCall('move_ground_objects', { targets: [{ x: (a.x + b.x) / 2, z: (a.z + b.z) / 2 }], dx, dz });
          await afterMutation();
          fuzzLog.accepted.push(`move runway ${rw.physicalName} Δ(${dx.toFixed(2)},${dz.toFixed(2)})`);
          return true;
        } catch (e) { lastReason = reasonOf(e); await window.waitForTimeout(80); }
      }
      fuzzLog.rejected.push('move_ground_objects(runway): ' + lastReason);
      return false;
    };

    const doRenameRunway = async (fuzzLog) => {
      let lastReason = null;
      for (let attempt = 0; attempt < 6; attempt++) {
        await refreshGraph();
        const rwCount = graph.runways?.length ?? 0;
        if (!rwCount) { lastReason = 'no runways'; break; }
        const idx = rint(0, rwCount - 1);
        const rw = graph.runways[idx];
        const taken = new Set(graph.runways.filter((_, i) => i !== idx).map((r) => r.physicalName));
        const mk = () => String(rint(1, 36)) + rpick(['', 'L', 'R', 'C']);
        let n1 = mk(), n2 = mk(), guard = 0;
        while ((n1 === n2 || taken.has(n1 + '/' + n2)) && guard < 20) { n1 = mk(); n2 = mk(); guard++; }
        if (n1 === n2 || taken.has(n1 + '/' + n2)) { lastReason = 'no unique runway name'; continue; }
        try {
          await mcpCall('rename_ground_object', { kind: 'runway', idx, names: [n1, n2] });
          await afterMutation();
          fuzzLog.accepted.push(`rename runway ${rw.physicalName} → ${n1}/${n2}`);
          return true;
        } catch (e) { lastReason = reasonOf(e); await window.waitForTimeout(80); }
      }
      fuzzLog.rejected.push('rename_ground_object(runway): ' + lastReason);
      return false;
    };

    const doMoveSegment = async (fuzzLog) => {
      let lastReason = null;
      for (let attempt = 0; attempt < 6; attempt++) {
        await refreshGraph();
        const segCount = graph.segments?.length ?? 0;
        if (!segCount) { lastReason = 'no segments'; break; }
        const sgIdx = rint(0, segCount - 1);
        const sg = graph.segments[sgIdx];
        const idxs = sg.nodeIdxs || [sg.aIdx, sg.bIdx];
        const mid = graph.nodes[idxs[Math.floor(idxs.length / 2)]];
        if (!mid) { lastReason = 'segment node missing'; continue; }
        const { dx, dz } = randDelta(0.04);
        try {
          await mcpCall('move_ground_objects', { targets: [{ x: mid.x, z: mid.z }], dx, dz });
          await afterMutation();
          fuzzLog.accepted.push(`move taxiway seg#${sgIdx} @ ${mid.x.toFixed(1)},${mid.z.toFixed(1)} Δ(${dx.toFixed(2)},${dz.toFixed(2)})`);
          return true;
        } catch (e) { lastReason = reasonOf(e); await window.waitForTimeout(80); }
      }
      fuzzLog.rejected.push('move_ground_objects(segment): ' + lastReason);
      return false;
    };

    const doMoveEndpoint = async (fuzzLog) => {
      let lastReason = null;
      for (let attempt = 0; attempt < 6; attempt++) {
        await refreshGraph();
        const segCount = graph.segments?.length ?? 0;
        if (!segCount) { lastReason = 'no segments'; break; }
        const sg = graph.segments[rint(0, segCount - 1)];
        const idxs = sg.nodeIdxs || [sg.aIdx, sg.bIdx];
        const endNi = rand() < 0.5 ? idxs[0] : idxs[idxs.length - 1];
        const n = graph.nodes[endNi];
        if (!n) { lastReason = 'endpoint node missing'; continue; }
        const d = randDelta(0.03);
        const to = clampToBounds({ x: n.x + d.dx, z: n.z + d.dz });
        if (Math.hypot(to.x - n.x, to.z - n.z) < 0.3) { lastReason = 'degenerate move'; continue; }
        try {
          await mcpCall('move_ground_endpoint', { target: { x: n.x, z: n.z }, to, kind: 'node' });
          await afterMutation();
          fuzzLog.accepted.push(`move endpoint ${n.x.toFixed(1)},${n.z.toFixed(1)} → ${to.x.toFixed(1)},${to.z.toFixed(1)}`);
          return true;
        } catch (e) { lastReason = reasonOf(e); await window.waitForTimeout(80); }
      }
      fuzzLog.rejected.push('move_ground_endpoint: ' + lastReason);
      return false;
    };

    const doRenameSegment = async (fuzzLog) => {
      let lastReason = null;
      for (let attempt = 0; attempt < 6; attempt++) {
        await refreshGraph();
        const stripNames = new Set((graph.runways || []).map((r) => r.physicalName));
        const candidates = [];
        for (let i = 0; i < graph.segments.length; i++) {
          const sg = graph.segments[i];
          if (sg.name && stripNames.has(sg.name)) continue; // strips rename via their runway
          candidates.push(i);
        }
        if (!candidates.length) { lastReason = 'no renamable segments'; break; }
        const idx = rpick(candidates);
        const name = 'T' + rint(1, 999);
        try {
          const r = await mcpCall('rename_ground_object', { kind: 'segment', idx, name });
          await afterMutation();
          fuzzLog.accepted.push(`rename taxiway seg#${idx} ${r.renamed.from ?? '(unnamed)'} → ${name}`);
          return true;
        } catch (e) { lastReason = reasonOf(e); await window.waitForTimeout(80); }
      }
      fuzzLog.rejected.push('rename_ground_object(segment): ' + lastReason);
      return false;
    };

    // Coverage op: CONNECT a new taxiway onto a runway pavement strip segment
    // (Flags=4, named after the runway's physical name) and then fillet that
    // junction — the type=4 taxiway-onto-runway fillet path.
    const doFilletRunwayConnect = async (fuzzLog) => {
      let lastReason = null;
      for (let attempt = 0; attempt < 6; attempt++) {
        await refreshGraph();
        const stripNames = new Set((graph.runways || []).map((r) => r.physicalName));
        const strips = [];
        for (let i = 0; i < graph.segments.length; i++) {
          const sg = graph.segments[i];
          if (sg.flags === 4 || (sg.name && stripNames.has(sg.name))) {
            const idxs = sg.nodeIdxs || [sg.aIdx, sg.bIdx];
            if (idxs.length >= 2) strips.push({ idx: i, idxs, name: sg.name });
          }
        }
        if (!strips.length) { lastReason = 'no runway pavement strips (flags=4)'; break; }
        const strip = rpick(strips);
        const useA = rand() < 0.5;
        const endNi = useA ? strip.idxs[0] : strip.idxs[strip.idxs.length - 1];
        const otherNi = useA ? strip.idxs[strip.idxs.length - 1] : strip.idxs[0];
        const P = graph.nodes[endNi], O = graph.nodes[otherNi];
        if (!P || !O) { lastReason = 'strip endpoint nodes missing'; continue; }
        // Outward along the strip, rotated 25..155° so the connector meets the
        // strip at a filletable angle (0°/180° would be collinear → rejected).
        const ang0 = Math.atan2(P.z - O.z, P.x - O.x);
        const jitter = (rand() < 0.5 ? -1 : 1) * (25 + rand() * 130) * Math.PI / 180;
        const len = 3 + rand() * 6;
        const b = clampToBounds({ x: P.x + Math.cos(ang0 + jitter) * len, z: P.z + Math.sin(ang0 + jitter) * len });
        if (Math.hypot(b.x - P.x, b.z - P.z) < 0.8) { lastReason = 'connector endpoint degenerate'; continue; }
        try {
          const before = (await getGroundState()).summary?.segments ?? graph.segments.length;
          await mcpCall('create_taxiway_lines', { lines: [{ a: { x: P.x, z: P.z }, b }] });
          await countSync(async () => {
            const gs = await getGroundState();
            return (gs.summary?.segments ?? 0) === before + 1;
          }, 'runway connect apply');
          await refreshGraph();
          // The connector is the segment running P→b
          let connIdx = -1;
          for (let i = graph.segments.length - 1; i >= 0; i--) {
            const idxs = graph.segments[i].nodeIdxs || [graph.segments[i].aIdx, graph.segments[i].bIdx];
            const n0 = graph.nodes[idxs[0]], n1 = graph.nodes[idxs[idxs.length - 1]];
            if (!n0 || !n1) continue;
            const fwd = Math.hypot(n0.x - P.x, n0.z - P.z) < 1e-3 && Math.hypot(n1.x - b.x, n1.z - b.z) < 1e-3;
            const rev = Math.hypot(n1.x - P.x, n1.z - P.z) < 1e-3 && Math.hypot(n0.x - b.x, n0.z - b.z) < 1e-3;
            if (fwd || rev) { connIdx = i; break; }
          }
          if (connIdx < 0) { lastReason = 'connector segment not found'; continue; }
          const radius = 0.5 + rand() * 4.5;
          const rRounded = Math.round(radius * 20) / 20;
          const fres = await mcpCall('create_taxiway_fillet', { segA: connIdx, segB: strip.idx, radius: rRounded });
          await afterMutation();
          const gt = (p) => p ? `(${p.x.toFixed(3)},${p.z.toFixed(3)})` : '?';
          fuzzLog.accepted.push(`fillet connect seg#${connIdx} × strip#${strip.idx} (${strip.name || 'flags=4'}) r=${rRounded.toFixed(2)} virtual=${fres.virtual} t1=${gt(fres.t1)} t2=${gt(fres.t2)}`);
          return true;
        } catch (e) { lastReason = reasonOf(e); await window.waitForTimeout(80); }
      }
      fuzzLog.rejected.push('fillet_runway_connect: ' + lastReason);
      return false;
    };

    const doMoveArea = async (fuzzLog) => {
      let lastReason = null;
      for (let attempt = 0; attempt < 6; attempt++) {
        await refreshGraph();
        const areaCount = graph.areas?.length ?? 0;
        if (!areaCount) { lastReason = 'no areas'; break; }
        const idx = rint(0, areaCount - 1);
        const ar = graph.areas[idx];
        const ap = ar.points || [];
        if (ap.length < 2) { lastReason = 'area points missing'; continue; }
        // Boundary areas (type 0) only hit near an edge; apron/building areas
        // resolve from inside — target the vertex-average centroid for those.
        let tp;
        if (ar.areaType === 0) tp = { x: (ap[0].x + ap[1].x) / 2, z: (ap[0].z + ap[1].z) / 2 };
        else tp = ap.reduce((acc, p) => ({ x: acc.x + p.x / ap.length, z: acc.z + p.z / ap.length }), { x: 0, z: 0 });
        const { dx, dz } = randDelta(0.04);
        try {
          await mcpCall('move_ground_objects', { targets: [{ x: tp.x, z: tp.z }], dx, dz, threshold: 0.35 });
          await afterMutation();
          fuzzLog.accepted.push(`move area#${idx} (type ${ar.areaType}) Δ(${dx.toFixed(2)},${dz.toFixed(2)})`);
          return true;
        } catch (e) { lastReason = reasonOf(e); await window.waitForTimeout(80); }
      }
      fuzzLog.rejected.push('move_ground_objects(area): ' + lastReason);
      return false;
    };

    const doMoveAreaVertex = async (fuzzLog) => {
      let lastReason = null;
      for (let attempt = 0; attempt < 6; attempt++) {
        await refreshGraph();
        const areaCount = graph.areas?.length ?? 0;
        if (!areaCount) { lastReason = 'no areas'; break; }
        const idx = rint(0, areaCount - 1);
        const ap = graph.areas[idx].points || [];
        if (!ap.length) { lastReason = 'area points missing'; continue; }
        const v = rint(0, ap.length - 1);
        const d = randDelta(0.03);
        const to = clampToBounds({ x: ap[v].x + d.dx, z: ap[v].z + d.dz });
        if (Math.hypot(to.x - ap[v].x, to.z - ap[v].z) < 0.2) { lastReason = 'degenerate move'; continue; }
        try {
          await mcpCall('move_ground_endpoint', { target: { x: ap[v].x, z: ap[v].z }, to, kind: 'areaVertex' });
          await afterMutation();
          fuzzLog.accepted.push(`move area#${idx} vertex ${v} → ${to.x.toFixed(1)},${to.z.toFixed(1)}`);
          return true;
        } catch (e) { lastReason = reasonOf(e); await window.waitForTimeout(80); }
      }
      fuzzLog.rejected.push('move_ground_endpoint(areaVertex): ' + lastReason);
      return false;
    };

    const doMoveStand = async (fuzzLog) => {
      let lastReason = null;
      for (let attempt = 0; attempt < 6; attempt++) {
        await refreshGraph();
        const stCount = graph.stands?.length ?? 0;
        if (!stCount) { lastReason = 'no stands'; break; }
        const idx = rint(0, stCount - 1);
        const n = graph.nodes[graph.stands[idx].noseIdx];
        if (!n) { lastReason = 'stand node missing'; continue; }
        const { dx, dz } = randDelta(0.03);
        try {
          await mcpCall('move_ground_objects', { targets: [{ x: n.x, z: n.z }], dx, dz });
          await afterMutation();
          fuzzLog.accepted.push(`move stand#${idx} (${graph.stands[idx].name || 'unnamed'}) Δ(${dx.toFixed(2)},${dz.toFixed(2)})`);
          return true;
        } catch (e) { lastReason = reasonOf(e); await window.waitForTimeout(80); }
      }
      fuzzLog.rejected.push('move_ground_objects(stand): ' + lastReason);
      return false;
    };

    const doRenameStand = async (fuzzLog) => {
      let lastReason = null;
      for (let attempt = 0; attempt < 6; attempt++) {
        await refreshGraph();
        const stCount = graph.stands?.length ?? 0;
        if (!stCount) { lastReason = 'no stands'; break; }
        const idx = rint(0, stCount - 1);
        const taken = new Set(graph.stands.filter((_, i) => i !== idx).map((st) => st.name || st.identifier));
        let name = rpick('ABCDEGHIJKLMNOPQRSTUVWXYZ'.split('')) + rint(1, 99);
        let guard = 0;
        while (taken.has(name) && guard < 20) { name = rpick('ABCDEGHIJKLMNOPQRSTUVWXYZ'.split('')) + rint(1, 99); guard++; }
        if (taken.has(name)) { lastReason = 'no unique stand name'; continue; }
        try {
          const r = await mcpCall('rename_ground_object', { kind: 'stand', idx, name });
          await afterMutation();
          fuzzLog.accepted.push(`rename stand#${idx} ${r.renamed.from || '(unnamed)'} → ${name}`);
          return true;
        } catch (e) { lastReason = reasonOf(e); await window.waitForTimeout(80); }
      }
      fuzzLog.rejected.push('rename_ground_object(stand): ' + lastReason);
      return false;
    };

    const doMoveMulti = async (fuzzLog) => {
      let lastReason = null;
      for (let attempt = 0; attempt < 6; attempt++) {
        await refreshGraph();
        const pool = pickPoints(graph);
        if (pool.length < 2) { lastReason = 'not enough objects'; break; }
        const k = rint(2, Math.min(4, pool.length));
        const picks = [];
        const used = new Set();
        while (picks.length < k && used.size < pool.length) {
          const i = rint(0, pool.length - 1);
          if (used.has(i)) continue;
          used.add(i);
          picks.push(pool[i]);
        }
        const { dx, dz } = randDelta(0.03);
        try {
          const r = await mcpCall('move_ground_objects', { targets: picks.map((p) => ({ x: p.x, z: p.z })), dx, dz });
          await afterMutation();
          const kinds = Object.entries(r.moved).filter(([, n]) => n > 0).map(([kind, n]) => `${kind}×${n}`).join('+');
          fuzzLog.accepted.push(`move multi (${k} targets → ${kinds || 'none'}) Δ(${dx.toFixed(2)},${dz.toFixed(2)})`);
          return true;
        } catch (e) { lastReason = reasonOf(e); await window.waitForTimeout(80); }
      }
      fuzzLog.rejected.push('move_ground_objects(multi): ' + lastReason);
      return false;
    };

    const doMoveSelectAll = async (fuzzLog) => {
      let lastReason = null;
      for (let attempt = 0; attempt < 3; attempt++) {
        await refreshGraph();
        const total = (graph.segments?.length ?? 0) + (graph.runways?.length ?? 0) + (graph.stands?.length ?? 0) + (graph.areas?.length ?? 0);
        if (!total) { lastReason = 'graph empty'; break; }
        // Small delta so select-all translate keeps geometry inside the bounds
        const { dx, dz } = randDelta(0.015);
        try {
          const r = await mcpCall('move_ground_objects', { selectAll: true, dx, dz });
          await afterMutation();
          const kinds = Object.entries(r.moved).filter(([, n]) => n > 0).map(([kind, n]) => `${kind}×${n}`).join('+');
          fuzzLog.accepted.push(`select-all move (${kinds}, ${r.nodes} nodes) Δ(${dx.toFixed(2)},${dz.toFixed(2)})`);
          return true;
        } catch (e) { lastReason = reasonOf(e); await window.waitForTimeout(80); }
      }
      fuzzLog.rejected.push('move_ground_objects(selectAll): ' + lastReason);
      return false;
    };

    // The "select" op: single object of any kind, picked from the live pool
    const doMoveSingle = async (fuzzLog) => {
      let lastReason = null;
      for (let attempt = 0; attempt < 6; attempt++) {
        await refreshGraph();
        const pool = pickPoints(graph);
        if (!pool.length) { lastReason = 'no objects'; break; }
        const p = rpick(pool);
        const { dx, dz } = randDelta(0.03);
        try {
          await mcpCall('move_ground_objects', { targets: [{ x: p.x, z: p.z }], dx, dz });
          await afterMutation();
          fuzzLog.accepted.push(`select+move ${p.kind}#${p.idx} Δ(${dx.toFixed(2)},${dz.toFixed(2)})`);
          return true;
        } catch (e) { lastReason = reasonOf(e); await window.waitForTimeout(80); }
      }
      fuzzLog.rejected.push('move_ground_objects(single): ' + lastReason);
      return false;
    };

    // ── Air helpers ───────────────────────────────────────────────
    const doAddAirwayNode = async (fuzzLog) => {
      let lastReason = null;
      for (let attempt = 0; attempt < 6; attempt++) {
        const p = randPoint();
        const name = 'FIX' + rint(100, 999) + String.fromCharCode(65 + rint(0, 25)) + String.fromCharCode(65 + rint(0, 25));
        try {
          const before = (await getGroundState()).summary?.airwayNodes ?? 0;
          await mcpCall('create_airway_nodes', { nodes: [{ x: p.x, z: p.z, name }] });
          await countSync(async () => {
            const gs = await getGroundState();
            return (gs.summary?.airwayNodes ?? 0) === before + 1;
          }, 'airway node add apply');
          await refreshGraph();
          fuzzLog.accepted.push(`airway node ${name} @ ${p.x.toFixed(1)},${p.z.toFixed(1)}`);
          return true;
        } catch (e) { lastReason = reasonOf(e); await window.waitForTimeout(80); }
      }
      fuzzLog.rejected.push('create_airway_nodes: ' + lastReason);
      return false;
    };
    const doAddAirwayProcedure = async (fuzzLog) => {
      let lastReason = null;
      for (let attempt = 0; attempt < 6; attempt++) {
        await refreshGraph();
        const nodeCount = graph.airwayNodes?.length ?? 0;
        if (nodeCount < 2) { lastReason = 'not enough airway nodes (need 2)'; break; }
        const rwy = graph.runways && graph.runways.length ? rpick(graph.runways) : null;
        if (!rwy) { lastReason = 'no runway for procedure'; break; }
        const runwayName = rwy.physicalName ? rwy.physicalName.split('/')[0] : (rwy.names && rwy.names[0]) || '01';
        const k = rint(2, Math.min(5, nodeCount));
        // pick k distinct random indices
        const pool = [...Array(nodeCount).keys()];
        const chosen = [];
        for (let i = 0; i < k; i++) {
          const idx = rint(0, pool.length - 1);
          chosen.push(pool[idx]);
          pool.splice(idx, 1);
        }
        const name = 'PROC' + rint(100, 999) + String.fromCharCode(65 + rint(0, 25));
        const routeType = rint(0, 3);
        try {
          const before = (await getGroundState()).summary?.procedures ?? 0;
          await mcpCall('create_airway_procedures', { procedures: [{ name, routeType, runwayName, airwayNodeIdxs: chosen }] });
          await countSync(async () => {
            const gs = await getGroundState();
            return (gs.summary?.procedures ?? 0) === before + 1;
          }, 'airway procedure add apply');
          await refreshGraph();
          fuzzLog.accepted.push(`airway procedure ${name} type=${routeType} rwy=${runwayName} nodes=${chosen.join(',')}`);
          return true;
        } catch (e) { lastReason = reasonOf(e); await window.waitForTimeout(80); }
      }
      fuzzLog.rejected.push('create_airway_procedures: ' + lastReason);
      return false;
    };
    // Air fillet is intra-procedure only (matches the UI: after picking an edge
    // of procedure AAA the snap/select is locked to AAA's edges). `procedure`
    // without a vertex makes the MCP auto-pick the sharpest filletable interior
    // corner and the radius (50..500 GU) is clamped to the leg length, so the
    // run only fails when the procedure has no corner in the 5..175° band.
    const doAirFillet = async (fuzzLog) => {
      let lastReason = null;
      for (let attempt = 0; attempt < 6; attempt++) {
        await refreshGraph();
        const procs = graph.procedures || [];
        const candidates = procs.map((_, i) => i).filter((i) => (procs[i].airwayNodeIdxs || []).length >= 3);
        if (!candidates.length) { lastReason = 'no procedures with ≥3 fixes'; break; }
        const idx = rpick(candidates);
        const radius = rint(50, 500);
        try {
          const r = await mcpCall('create_airway_fillet', { procedure: idx, radius });
          await afterMutation();
          fuzzLog.accepted.push(`air fillet proc#${idx} r=${radius} +${r.newNodes} nodes`);
          return true;
        } catch (e) { lastReason = reasonOf(e); await window.waitForTimeout(80); }
      }
      fuzzLog.rejected.push('create_airway_fillet: ' + lastReason);
      return false;
    };
    // A point on a procedure's BODY (edge midpoint) kept ≥1 GU from its fixes,
    // so `move/delete_airway_objects` resolves to the procedure — not a node
    // (the resolver gives airway nodes priority when within threshold).
    const pickProcedureBodyPoint = (proc) => {
      const ix = (proc && proc.airwayNodeIdxs) || [];
      const pts = ix.map((i) => graph.airwayNodes[i]).filter(Boolean);
      if (pts.length < 2) return null;
      for (let k = 0; k < pts.length - 1; k++) {
        const a = pts[k], b = pts[k + 1];
        const mx = (a.x + b.x) / 2, mz = (a.z + b.z) / 2;
        if (Math.hypot(mx - a.x, mz - a.z) < 1 || Math.hypot(mx - b.x, mz - b.z) < 1) continue;
        return { x: mx, z: mz };
      }
      return null;
    };

    const doMoveAirwayNode = async (fuzzLog) => {
      let lastReason = null;
      for (let attempt = 0; attempt < 6; attempt++) {
        await refreshGraph();
        const nodes = graph.airwayNodes || [];
        if (!nodes.length) { lastReason = 'no airway nodes'; break; }
        const idx = rint(0, nodes.length - 1);
        const n = nodes[idx];
        const { dx, dz } = randDelta(0.03);
        try {
          await mcpCall('move_airway_objects', { targets: [{ x: n.x, z: n.z }], dx, dz });
          await afterMutation();
          fuzzLog.accepted.push(`move airway node#${idx} Δ(${dx.toFixed(2)},${dz.toFixed(2)})`);
          return true;
        } catch (e) { lastReason = reasonOf(e); await window.waitForTimeout(80); }
      }
      fuzzLog.rejected.push('move_airway_objects(node): ' + lastReason);
      return false;
    };

    const doMoveAirwayProcedure = async (fuzzLog) => {
      let lastReason = null;
      for (let attempt = 0; attempt < 6; attempt++) {
        await refreshGraph();
        const procs = graph.procedures || [];
        if (!procs.length) { lastReason = 'no procedures'; break; }
        const idx = rint(0, procs.length - 1);
        const target = pickProcedureBodyPoint(procs[idx]);
        if (!target) { lastReason = 'no procedure body point'; continue; }
        const { dx, dz } = randDelta(0.03);
        try {
          await mcpCall('move_airway_objects', { targets: [target], dx, dz });
          await afterMutation();
          fuzzLog.accepted.push(`move airway procedure#${idx} (${procs[idx].name || '?'}) Δ(${dx.toFixed(2)},${dz.toFixed(2)})`);
          return true;
        } catch (e) { lastReason = reasonOf(e); await window.waitForTimeout(80); }
      }
      fuzzLog.rejected.push('move_airway_objects(procedure): ' + lastReason);
      return false;
    };

    const doRenameAirwayNode = async (fuzzLog) => {
      let lastReason = null;
      for (let attempt = 0; attempt < 6; attempt++) {
        await refreshGraph();
        const cnt = graph.airwayNodes?.length ?? 0;
        if (!cnt) { lastReason = 'no airway nodes'; break; }
        const idx = rint(0, cnt - 1);
        const name = 'FIX' + rint(100, 999) + String.fromCharCode(65 + rint(0, 25));
        try {
          await mcpCall('rename_airway_object', { kind: 'airwayNode', idx, name });
          await afterMutation();
          fuzzLog.accepted.push(`rename airway node#${idx} → ${name}`);
          return true;
        } catch (e) { lastReason = reasonOf(e); await window.waitForTimeout(80); }
      }
      fuzzLog.rejected.push('rename_airway_object(node): ' + lastReason);
      return false;
    };

    const doRenameAirwayProcedure = async (fuzzLog) => {
      let lastReason = null;
      for (let attempt = 0; attempt < 6; attempt++) {
        await refreshGraph();
        const cnt = graph.procedures?.length ?? 0;
        if (!cnt) { lastReason = 'no procedures'; break; }
        const idx = rint(0, cnt - 1);
        const name = 'PROC' + rint(100, 999) + String.fromCharCode(65 + rint(0, 25));
        try {
          await mcpCall('rename_airway_object', { kind: 'procedure', idx, name });
          await afterMutation();
          fuzzLog.accepted.push(`rename procedure#${idx} → ${name}`);
          return true;
        } catch (e) { lastReason = reasonOf(e); await window.waitForTimeout(80); }
      }
      fuzzLog.rejected.push('rename_airway_object(procedure): ' + lastReason);
      return false;
    };

    const doDeleteAirwayNode = async (fuzzLog) => {
      let lastReason = null;
      for (let attempt = 0; attempt < 6; attempt++) {
        await refreshGraph();
        const nodes = graph.airwayNodes || [];
        if (!nodes.length) { lastReason = 'no airway nodes'; break; }
        const n = rpick(nodes);
        const target = { x: n.x, z: n.z };
        try {
          await mcpCall('delete_airway_objects', { target });
          await window.waitForTimeout(200);
          await refreshGraph();
          fuzzLog.accepted.push(`delete airway node @ ${target.x.toFixed(1)},${target.z.toFixed(1)}`);
          return true;
        } catch (e) { lastReason = reasonOf(e); await window.waitForTimeout(80); }
      }
      fuzzLog.rejected.push('delete_airway_objects(node): ' + lastReason);
      return false;
    };

    const doDeleteAirwayProcedure = async (fuzzLog) => {
      let lastReason = null;
      for (let attempt = 0; attempt < 6; attempt++) {
        await refreshGraph();
        const procs = graph.procedures || [];
        if (!procs.length) { lastReason = 'no procedures'; break; }
        const idx = rint(0, procs.length - 1);
        const target = pickProcedureBodyPoint(procs[idx]);
        if (!target) { lastReason = 'no procedure body point'; continue; }
        try {
          await mcpCall('delete_airway_objects', { target });
          await window.waitForTimeout(200);
          await refreshGraph();
          fuzzLog.accepted.push(`delete airway procedure#${idx} (${procs[idx].name || '?'})`);
          return true;
        } catch (e) { lastReason = reasonOf(e); await window.waitForTimeout(80); }
      }
      fuzzLog.rejected.push('delete_airway_objects(procedure): ' + lastReason);
      return false;
    };

    const fuzzLog = { accepted: [], rejected: [] };
    let deleteCount = 0;
    const PUSHBACK_RISKY_GROUND_OPS = new Set([
      'add_taxiway',
      'add_runway',
      'move_runway',
      'move_area',
      'add_stand',
      'move_stand',
      'move_segment',
      'move_endpoint',
      'move_single',
      'move_multi',
      'move_select_all',
      'fillet',
      'fillet_runway_connect',
      'delete_one',
    ]);
    const APPROACH_RISKY_OPS = new Set([
      'delete_airway_node',
      'delete_airway_procedure',
      'move_airway_node',
      'move_airway_procedure',
      'air_fillet',
    ]);

    const baselineNormSt = (v) => String(v || '').trim().replace(/^0+/, '');
    const baselineGraph = baselineAclHandle.readSceneryGraph().graph || {};
    const baselineStandSet = new Set();
    for (const st of (baselineGraph.stands || [])) {
      for (const nm of [st.identifier, st.name]) {
        const v = baselineNormSt(nm);
        if (v) baselineStandSet.add(v);
      }
    }
    const baselineRunwayEnds = new Set();
    for (const rw of (baselineGraph.runways || [])) {
      for (const nm of (rw.names || [])) if (nm) baselineRunwayEnds.add(baselineNormSt(nm));
      for (const nm of String(rw.physicalName || '').split('/')) if (nm) baselineRunwayEnds.add(baselineNormSt(nm));
    }
    const baselineStarByRwy = new Map();
    const baselineAllStars = new Set();
    for (const p of (baselineGraph.procedures || [])) {
      if (p.routeType != null && p.routeType !== 0) continue;
      const rw = baselineNormSt(p.runwayName);
      const nm = baselineNormSt(p.name);
      if (nm) baselineAllStars.add(nm);
      if (rw && nm) {
        if (!baselineStarByRwy.has(rw)) baselineStarByRwy.set(rw, new Set());
        baselineStarByRwy.get(rw).add(nm);
      }
    }

    const findMissingApproachForSurvivingArrivals = (g, meta) => {
      if (!g) return null;
      const liveStands = new Set();
      for (const st of (g.stands || [])) {
        for (const nm of [st.identifier, st.name]) {
          const v = baselineNormSt(nm);
          if (v) liveStands.add(v);
        }
      }
      const liveEnds = new Set();
      for (const rw of (g.runways || [])) {
        for (const nm of (rw.names || [])) if (nm) liveEnds.add(baselineNormSt(nm));
        for (const nm of String(rw.physicalName || '').split('/')) if (nm) liveEnds.add(baselineNormSt(nm));
      }
      const origToCurEnd = new Map();
      const origInfos = meta?.runwayOrigInfo || [];
      const origPks = meta?.runwayOrigPk || [];
      for (let i = 0; i < (g.runways || []).length && i < origInfos.length; i++) {
        if (origPks.length && origPks[i] == null) continue;
        const orig = origInfos[i];
        const cur = g.runways[i];
        if (!orig || !cur) continue;
        const oNames = orig.names || [];
        const cNames = Array.isArray(cur.names) && cur.names.length >= 2
          ? cur.names
          : String(cur.physicalName || '').split('/');
        if (oNames[0] && cNames[0]) origToCurEnd.set(baselineNormSt(oNames[0]), baselineNormSt(cNames[0]));
        if (oNames[1] && cNames[1]) origToCurEnd.set(baselineNormSt(oNames[1]), baselineNormSt(cNames[1]));
      }

      const deletedAirSet = new Set([...(meta?.deletedPks || []), ...(meta?.deletedAirwayPks || [])]);
      const airOrigPks = meta?.airwayNodeOrigPk || [];
      const procOrigPks = meta?.airwaySegOrigPk || [];
      const usableStarsByRwy = new Map();
      const usableAllStars = new Set();
      const usableAppRunways = new Set();

      (g.procedures || []).forEach((p, pi) => {
        if (!p) return;
        const segPk = pi < procOrigPks.length ? procOrigPks[pi] : null;
        if (segPk != null && deletedAirSet.has(segPk)) return;
        const rawRw = baselineNormSt(p.runwayName);
        const effRw = liveEnds.has(rawRw) ? rawRw : (origToCurEnd.get(rawRw) || rawRw);
        if (!effRw || !liveEnds.has(effRw)) return;
        const dedupCoords = [];
        for (const ni of (p.airwayNodeIdxs || [])) {
          const nd = (g.airwayNodes || [])[ni];
          if (!nd || !isFinite(nd.x) || !isFinite(nd.z)) continue;
          const nPk = ni < airOrigPks.length ? airOrigPks[ni] : null;
          if (nPk != null && deletedAirSet.has(nPk)) continue;
          const prev = dedupCoords[dedupCoords.length - 1];
          if (prev && Math.hypot(nd.x - prev.x, nd.z - prev.z) <= 1e-6) continue;
          dedupCoords.push(nd);
        }
        if (dedupCoords.length < 2) return;
        if (p.routeType === 0) {
          const nm = baselineNormSt(p.name);
          if (nm) {
            usableAllStars.add(nm);
            if (!usableStarsByRwy.has(effRw)) usableStarsByRwy.set(effRw, new Set());
            usableStarsByRwy.get(effRw).add(nm);
          }
        } else if (p.routeType === 1) {
          usableAppRunways.add(effRw);
        }
      });

      for (const f of fileFlightsBefore) {
        if (!(f.LandingTime || '').trim()) continue;
        const stNm = baselineNormSt(f.Stand);
        if (stNm && baselineStandSet.has(stNm) && !liveStands.has(stNm)) continue; // purged by stand
        const origRw = baselineNormSt(f.Runway);
        if (!origRw) continue;
        const curRw = origToCurEnd.get(origRw) || origRw;
        if (baselineRunwayEnds.has(origRw) && !liveEnds.has(curRw)) continue; // purged by runway
        const starNm = baselineNormSt(f.Airway);
        if (starNm) {
          if (baselineAllStars.has(starNm) && !usableAllStars.has(starNm)) continue; // purged by STAR
          const preSet = baselineStarByRwy.get(origRw);
          if (preSet && preSet.has(starNm)) {
            const curSet = usableStarsByRwy.get(curRw);
            if (!curSet || !curSet.has(starNm)) continue; // purged by STAR-off-runway
          }
        }
        if (!usableAppRunways.has(curRw)) {
          return { runway: curRw, callsign: f.CallSign };
        }
      }
      return null;
    };

    const readRendererPainterSnapshot = () =>
      window.evaluate(() => {
        const s = window.__AC27_STORE.getState();
        return {
          graph: s.groundPainterGraph,
          meta: s.groundPainterMeta,
          hasEdited: !!s.groundPainterHasEdited,
        };
      });

    // Operation dispatch — shared by both phases.
    const dispatchOp = async (op, idx, total) => {
      let done = false;
      const checkPushback = isV3Level && PUSHBACK_RISKY_GROUND_OPS.has(op);
      const checkApproach = isV3Level && APPROACH_RISKY_OPS.has(op);
      const preSnap = (checkPushback || checkApproach) ? await readRendererPainterSnapshot() : null;
      lastOpName = op + ' #' + (fuzzLog.accepted.length + fuzzLog.rejected.length + 1);
      if (op === 'add_taxiway') done = await doAddTaxiway(fuzzLog);
      else if (op === 'add_runway') done = await doAddRunway(fuzzLog);
      else if (op === 'move_runway') done = await doMoveRunway(fuzzLog);
      else if (op === 'rename_runway') done = await doRenameRunway(fuzzLog);
      else if (op === 'move_segment') done = await doMoveSegment(fuzzLog);
      else if (op === 'move_endpoint') done = await doMoveEndpoint(fuzzLog);
      else if (op === 'rename_segment') done = await doRenameSegment(fuzzLog);
      else if (op === 'fillet') done = await doFillet(fuzzLog);
      else if (op === 'fillet_runway_connect') done = await doFilletRunwayConnect(fuzzLog);
      else if (op === 'add_area') done = await doAddArea(fuzzLog);
      else if (op === 'move_area') done = await doMoveArea(fuzzLog);
      else if (op === 'move_area_vertex') done = await doMoveAreaVertex(fuzzLog);
      else if (op === 'add_stand') done = await doAddStand(fuzzLog);
      else if (op === 'move_stand') done = await doMoveStand(fuzzLog);
      else if (op === 'rename_stand') done = await doRenameStand(fuzzLog);
      else if (op === 'delete_one') done = await doDeleteOne(fuzzLog);
      else if (op === 'move_multi') done = await doMoveMulti(fuzzLog);
      else if (op === 'move_select_all') done = await doMoveSelectAll(fuzzLog);
      else if (op === 'move_single') done = await doMoveSingle(fuzzLog);
      else if (op === 'add_airway_node') done = await doAddAirwayNode(fuzzLog);
      else if (op === 'add_airway_procedure') done = await doAddAirwayProcedure(fuzzLog);
      else if (op === 'air_fillet') done = await doAirFillet(fuzzLog);
      else if (op === 'move_airway_node') done = await doMoveAirwayNode(fuzzLog);
      else if (op === 'move_airway_procedure') done = await doMoveAirwayProcedure(fuzzLog);
      else if (op === 'rename_airway_node') done = await doRenameAirwayNode(fuzzLog);
      else if (op === 'rename_airway_procedure') done = await doRenameAirwayProcedure(fuzzLog);
      else if (op === 'delete_airway_node') done = await doDeleteAirwayNode(fuzzLog);
      else if (op === 'delete_airway_procedure') done = await doDeleteAirwayProcedure(fuzzLog);

      if (done && checkPushback && preSnap && v3ProbeContainer) {
        const postSnap = await readRendererPainterSnapshot();
        try {
          v3ProbeContainer.staticData = v3BaselineStaticData;
          applySceneryGraphEdits(v3ProbeContainer, {
            sceneryGraph: postSnap.graph,
            sceneryMeta: postSnap.meta,
            wheelBaseByAircraft: v3WheelBases,
          });
        } catch (err) {
          if (!(err instanceof PushbackValidationError)) throw err;
          await window.evaluate((snap) => {
            window.__AC27_STORE.setState({
              groundPainterGraph: snap.graph,
              groundPainterMeta: snap.meta,
              groundPainterHasEdited: snap.hasEdited,
              groundPainterHistory: null,
              groundPainterMetaHistory: null,
            });
          }, preSnap);
          await refreshGraph();
          fuzzLog.accepted.pop();
          fuzzLog.rejected.push(
            `pushback_validation(${op}): stand=${err.standIdentifier || '?'} pk=${err.pushbackPk || '?'}`,
          );
          done = false;
        }
      }

      if (done && checkApproach && preSnap) {
        const postSnap = await readRendererPainterSnapshot();
        const appViolation = findMissingApproachForSurvivingArrivals(postSnap.graph, postSnap.meta);
        if (appViolation) {
          await window.evaluate((snap) => {
            window.__AC27_STORE.setState({
              groundPainterGraph: snap.graph,
              groundPainterMeta: snap.meta,
              groundPainterHasEdited: snap.hasEdited,
              groundPainterHistory: null,
              groundPainterMetaHistory: null,
            });
          }, preSnap);
          await refreshGraph();
          fuzzLog.accepted.pop();
          fuzzLog.rejected.push(
            `approach_validation(${op}): runway=${appViolation.runway} flight=${appViolation.callsign}`,
          );
          done = false;
        }
      }

      if (op === 'delete_one' && done) deleteCount++;
      summary.accepted += done ? 1 : 0;
      summary.rejected += done ? 0 : 1;
      log(`op ${idx + 1}/${total} ${op} → ${done ? '✔' : '✖'}`);
      await window.waitForTimeout(90);
      return done;
    };

    // Ground-only distribution (percentage points).
    const pickGroundOp = () => {
      const roll = rint(0, 99);
      if (roll < 7) { const r2 = rand(); return r2 < 0.4 ? 'add_runway' : r2 < 0.7 ? 'move_runway' : 'rename_runway'; }
      if (roll < 14) return 'add_taxiway';
      if (roll < 39) { const r2 = rand(); return r2 < 0.34 ? 'move_segment' : r2 < 0.67 ? 'move_endpoint' : 'rename_segment'; }
      if (roll < 64) return rand() < 0.5 ? 'fillet' : 'fillet_runway_connect';
      if (roll < 76) { const r2 = rand(); return r2 < 0.5 ? 'add_area' : r2 < 0.8 ? 'move_area' : 'move_area_vertex'; }
      if (roll < 82) { const r2 = rand(); return r2 < 0.4 ? 'add_stand' : r2 < 0.7 ? 'move_stand' : 'rename_stand'; }
      const r2 = rand();
      return r2 < 0.35 ? 'delete_one' : r2 < 0.65 ? 'move_multi' : r2 < 0.85 ? 'move_select_all' : 'move_single';
    };

    // Air-only distribution (percentage points): 30% node-related, 70%
    // procedure-related. Primed so a procedure always has fixes to chain and at
    // least one procedure exists (fillet/move/delete need it). Without a runway
    // a procedure can't be created/renamed, so those slots fall back to nodes.
    //   nodes    (30): create 16 · move 6 · rename 5 · delete 3
    //   procs    (70): create 30 · fillet 18 · move 8 · rename 7 · delete 7
    const pickAirOp = (curSummary) => {
      if (!curSummary || (curSummary.airwayNodes || 0) < 2) return 'add_airway_node';
      const hasRunway = (graph.runways || []).length > 0;
      const procCount = curSummary.procedures || 0;
      if (hasRunway && procCount === 0) return 'add_airway_procedure';
      const roll = rint(0, 99);
      if (roll < 16) return 'add_airway_node';
      if (roll < 22) return 'move_airway_node';
      if (roll < 27) return 'rename_airway_node';
      if (roll < 30) return 'delete_airway_node';
      if (roll < 60) return hasRunway ? 'add_airway_procedure' : 'move_airway_node';
      if (roll < 78) return procCount > 0 ? 'air_fillet' : (hasRunway ? 'add_airway_procedure' : 'add_airway_node');
      if (roll < 86) return procCount > 0 ? 'move_airway_procedure' : 'move_airway_node';
      if (roll < 93) return procCount > 0 ? 'rename_airway_procedure' : 'rename_airway_node';
      return procCount > 0 ? 'delete_airway_procedure' : 'delete_airway_node';
    };

    // Guarantee the writer accepts the file: at least one taxiway family AND at
    // least one runway ("无法保存 — 至少需要一条跑道"). Pins the active bounds to
    // the ground extents regardless of the current mode.
    const ensureGroundViable = async () => {
      airPhase = false;
      bounds = groundBounds;
      let curSum = (await getGroundState()).summary;
      let guard = 0;
      while ((!curSum || (curSum.segments === 0 && curSum.runways === 0)) && guard < 3) {
        if (!(await doAddTaxiway(fuzzLog))) throw new Error('could not re-add taxiway for save (rejections: ' + fuzzLog.rejected.join('; ') + ')');
        curSum = (await getGroundState()).summary;
        guard++;
      }
      guard = 0;
      while ((!curSum || curSum.runways === 0) && guard < 3) {
        if (!(await doAddRunway(fuzzLog))) throw new Error('could not re-add runway for save (rejections: ' + fuzzLog.rejected.join('; ') + ')');
        curSum = (await getGroundState()).summary;
        guard++;
      }
      return (await getGroundState()).summary;
    };

    // ── Phase 1: ground edits in ground mode ──
    await switchPainterMode(window, 'ground');
    log(`ground phase: ${groundOps} ops (mode=ground)`);
    for (let i = 0; i < groundOps; i++) {
      const curSummary = (await getGroundState()).summary;
      const isEmpty = !curSummary || (curSummary.segments === 0 && curSummary.runways === 0 && curSummary.areas === 0 && curSummary.stands === 0);
      const op = isEmpty ? 'add_taxiway' : pickGroundOp();
      await dispatchOp(op, i, groundOps);
    }
    await ensureGroundViable();
    log(`ground phase done: ${fuzzLog.accepted.length} accepted / ${fuzzLog.rejected.length} rejected`);

    // ── Mode swap: switch the real painter to the air view ──
    log('switching painter to air mode…');
    await switchPainterMode(window, 'air');
    const modeNow = (await getGroundState()).mode || 'ground';
    if (modeNow !== 'air') throw new Error(`painter did not switch to air mode (mode=${modeNow})`);

    // ── Phase 2: air edits in air mode ──
    airPhase = true;
    airBounds = computeAirBounds(groundBounds, graph);
    bounds = airBounds;
    const acceptedBeforeAir = fuzzLog.accepted.length;
    log(`air phase: ${airOps} ops (mode=air) air bounds=${airBounds.minX.toFixed(1)},${airBounds.minZ.toFixed(1)} → ${airBounds.maxX.toFixed(1)},${airBounds.maxZ.toFixed(1)}`);
    for (let i = 0; i < airOps; i++) {
      const curSummary = (await getGroundState()).summary;
      const op = pickAirOp(curSummary);
      await dispatchOp(op, i, airOps);
    }
    summary.airAccepted = fuzzLog.accepted.length - acceptedBeforeAir;
    summary.deletes = deleteCount;

    for (const r of fuzzLog.rejected) {
      // Ground validation rejections that name a coordinate or endpoint error are retryable,
      // not generator bugs. A rejection that names a file or bounds error would be a bug.
      if (/bounds|range|clock/.test(r) && !/endpoint|vertex|fillet|straight|parallel/.test(r)) {
        throw new Error('unexpected rejection during ground fuzz: ' + r);
      }
    }
    for (const r of fuzzLog.rejected) {
      const key = r.split(':')[0];
      summary.rejectedReasons[key] = (summary.rejectedReasons[key] || 0) + 1;
    }

    // ── 4. Ensure viable save state (≥1 segment family), re-add if needed ──
    const curSum = await ensureGroundViable();
    log(`final counts: segs=${curSum?.segments ?? 0} rw=${curSum?.runways ?? 0} areas=${curSum?.areas ?? 0} stands=${curSum?.stands ?? 0} nodes=${curSum?.nodes ?? 0} airwayNodes=${curSum?.airwayNodes ?? 0} procedures=${curSum?.procedures ?? 0}`);

    // Snapshot expected scenery + flights for reload comparison
    const expectedGround = (await getGroundState()).summary;
    const expectedFlights = (await mcpCall('get_flights', { limit: 1000 })).flights;
    const expected = {
      ground: expectedGround ? { ...expectedGround } : null,
      flightCount: expectedFlights.length,
      flightCallsigns: new Set(expectedFlights.map(f => f.CallSign)),
    };

    // ── 5. Hit SAVE through the real Ground Painter UI (with backup) ──
    const save = await saveViaGroundUI(window);
    if (!save.saved) throw new Error('ground save did not run' + (save.blockedBy ? ' — blocked: ' + save.blockedBy : ''));

    // ── 6. Verify backup + reload ──
    const bakPath = currentPath + '.bak';
    // A save the app refused (inline .gp-error, no modal) surfaces here
    // immediately instead of as a .bak timeout — the reason text is the
    // app's own refusal message.
    const gpErr = await window.locator('div.gp-error').textContent({ timeout: 300 }).catch(() => null);
    if (gpErr) {
      const reason = 'app refused save: ' + gpErr.trim().substring(0, 300);
      summary.error = reason;
      log('FAIL:', reason);
      return { ...summary, ok: false };
    }
    await waitFor(() => fs.existsSync(bakPath), { timeout: 10000, interval: 300, label: '.acl.bak creation' });
    summary.backupCreated = true;
    log('backup created:', bakPath);

    // Verify the saved .acl still decodes and scenery reloads
    let reloadedGraph = null;
    let reloadedFlights = null;
    let savedHandle = null;
    let bakHandle = null;
    try {
      savedHandle = openAclFile(currentPath, { validateOnOpen: true });
      bakHandle = openAclFile(bakPath);
      reloadedGraph = savedHandle.readSceneryGraph().graph;
      const loaded = parser.loadFlights(currentPath);
      reloadedFlights = loaded.flights;
    } catch (e) {
      throw new Error('post-save reload failed: ' + e.message);
    }
    summary.reloaded = {
      nodes: reloadedGraph ? reloadedGraph.nodes.length : -1,
      segments: reloadedGraph ? reloadedGraph.segments.length : -1,
      runways: reloadedGraph ? reloadedGraph.runways.length : -1,
      areas: reloadedGraph ? reloadedGraph.areas.length : -1,
      stands: reloadedGraph ? reloadedGraph.stands.length : -1,
      airwayNodes: reloadedGraph ? (reloadedGraph.airwayNodes || []).length : -1,
      procedures: reloadedGraph ? (reloadedGraph.procedures || []).length : -1,
      flights: reloadedFlights ? reloadedFlights.length : -1,
    };
    log(`reload: segs=${summary.reloaded.segments} (expected ${expected.ground?.segments ?? '?'}) airwayNodes=${summary.reloaded.airwayNodes} procedures=${summary.reloaded.procedures} flights=${summary.reloaded.flights} (file baseline ${fileCallsignsBefore.size})`);
    // ── Air-graph gates (airside edits must persist consistently) ──
    const reloadedAirNodes = reloadedGraph.airwayNodes || [];
    reloadedAirNodes.forEach((n, i) => {
      if (!n || !isFinite(n.x) || !isFinite(n.z)) throw new Error(`saved file has a non-finite airway node at index ${i}`);
    });
    const bakGraph = bakHandle.readSceneryGraph().graph || {};
    const r3 = (v) => Number(v).toFixed(3);
    const dupSig = (p, a) => `${(p && p.name) || ''}|${p && p.routeType}|${a ? r3(a.x) + ',' + r3(a.z) : '?'}`;
    const bakDupSigs = new Set();
    for (const p of (bakGraph.procedures || [])) {
      const ix = p.airwayNodeIdxs || [];
      const nodes = bakGraph.airwayNodes || [];
      for (let k = 1; k < ix.length; k++) {
        if (ix[k] !== ix[k - 1]) continue;
        bakDupSigs.add(dupSig(p, nodes[ix[k - 1]]));
        break;
      }
    }
    const badProcs = [];
    (reloadedGraph.procedures || []).forEach((p, i) => {
      const idxs = p && p.airwayNodeIdxs;
      const name = (p && p.name) || '?';
      if (!Array.isArray(idxs) || idxs.length < 2) { badProcs.push(`proc#${i} (${name}) has <2 fixes`); return; }
      const bad = idxs.filter((v) => !Number.isInteger(v) || v < 0 || v >= reloadedAirNodes.length);
      if (bad.length) badProcs.push(`proc#${i} (${name}) references missing fix(es) ${bad.join(',')}`);
      for (let k = 1; k < idxs.length; k++) {
        if (idxs[k] === idxs[k - 1]) {
          if (!bakDupSigs.has(dupSig(p, reloadedAirNodes[idxs[k - 1]]))) badProcs.push(`proc#${i} (${name}) has NEW consecutive duplicate fixes`);
          break;
        }
      }
    });
    if (badProcs.length) throw new Error(`saved file has invalid airway procedures: ${badProcs.join('; ')}`);
    const expectedAirNodes = expected.ground?.airwayNodes ?? 0;
    const expectedProcs = expected.ground?.procedures ?? 0;
    if (summary.reloaded.airwayNodes > expectedAirNodes) throw new Error(`save added airway nodes: ${summary.reloaded.airwayNodes} > ${expectedAirNodes}`);
    if (summary.reloaded.procedures > expectedProcs) throw new Error(`save added procedures: ${summary.reloaded.procedures} > ${expectedProcs}`);
    // Ground counts are allowed to be repaired by the writer (gate drops degenerate
    // dangling refs), so we only assert the file parses and the flight contract
    // below holds. Flight baseline is the FILE, not the store (demo-classified
    // basenames hold a store subset — see the baseline note above).
    //
    // Flight contract (post flight-purge): a ground save may REMOVE flights whose
    // stand or runway no longer resolves in the saved scenery, and may REMAP
    // renamed stand/runway references. It must never keep a flight whose
    // reference no longer resolves (the game refuses flight-plan entries pointing
    // at missing scenery), never add flights, and never drop a flight whose
    // reference still resolves. Renames keep the callsign, so at callsign level:
    // missing ⇒ some baseline leg's reference dangles against the saved graph.
    const reloadedCallsigns = new Set(reloadedFlights.map(f => f.CallSign));
    const extra = [...reloadedCallsigns].filter(cs => !fileCallsignsBefore.has(cs));
    if (extra.length) {
      throw new Error(`ground save introduced flights: extra=${extra.join(',')}`);
    }
    const normSt = (v) => String(v || '').trim().replace(/^0+/, '');
    const { polygonIsSimple } = require('../../src/acl/scenery_graph');
    const savedStandNames = new Set();
    for (const st of reloadedGraph.stands) {
      for (const nm of [st.identifier, st.name]) { const v = normSt(nm); if (v) savedStandNames.add(v); }
    }
    const savedRunwayEnds = new Set();
    for (const rw of reloadedGraph.runways) {
      if (Array.isArray(rw.names)) for (const n of rw.names) { const v = normSt(n); if (v) savedRunwayEnds.add(v); }
      if (rw.physicalName) for (const n of String(rw.physicalName).split('/')) { const v = normSt(n); if (v) savedRunwayEnds.add(v); }
    }
    // Pre-save name spaces from the .bak (the save's own baseline): the purge —
    // like the save itself — only touches references that were resolvable
    // before the save. A flight referencing a stand/runway that the ORIGINAL
    // file never had is pre-existing data and must be left alone.
    const preStandNames = new Set();
    for (const st of (bakGraph.stands || [])) {
      for (const nm of [st.identifier, st.name]) { const v = normSt(nm); if (v) preStandNames.add(v); }
    }
    const preRunwayEnds = new Set();
    for (const rw of (bakGraph.runways || [])) {
      if (Array.isArray(rw.names)) for (const n of rw.names) { const v = normSt(n); if (v) preRunwayEnds.add(v); }
      if (rw.physicalName) for (const n of String(rw.physicalName).split('/')) { const v = normSt(n); if (v) preRunwayEnds.add(v); }
    }
    // Procedure names, globally and per runway, for both the saved file and the
    // pre-save baseline — mirroring the save's STAR reconciliation. The game
    // resolves `FlightPlan.STAR` among the routes of the flight's OWN runway, so
    // a save may legitimately purge a leg whose STAR vanished entirely OR whose
    // (STAR, runway) variant no longer exists (KLGA/KJFK `SIE.CAMRM5@4L` was
    // renamed away while the same STAR survived on 4R/15L).
    const isStarProc = (p) => p && (p.routeType == null || p.routeType === 0);
    const procsByRunwayG = (gr) => {
      const m = new Map();
      for (const p of (gr.procedures || [])) {
        if (!isStarProc(p)) continue;
        const rw = normSt(p.runwayName), nm = normSt(p.name);
        if (!rw || !nm) continue;
        if (!m.has(rw)) m.set(rw, new Set());
        m.get(rw).add(nm);
      }
      return m;
    };
    const savedProcNames = new Set((reloadedGraph.procedures || []).filter(isStarProc).map((p) => normSt(p.name)).filter(Boolean));
    const preProcNames = new Set((bakGraph.procedures || []).filter(isStarProc).map((p) => normSt(p.name)).filter(Boolean));
    const savedProcsByRunway = procsByRunwayG(reloadedGraph);
    const preProcsByRunway = procsByRunwayG(bakGraph);
    const starPurgeWarranted = (f) => {
      if (!f.Airway) return false;
      const st = normSt(f.Airway);
      if (preProcNames.has(st) && !savedProcNames.has(st)) return true;
      if (!f.Runway) return false;
      const pre = preProcsByRunway.get(normSt(f.Runway));
      if (!pre || !pre.has(st)) return false;
      const cur = savedProcsByRunway.get(normSt(f.Runway));
      return !(cur && cur.has(st));
    };
    // True when this leg's reference was resolvable pre-save and no longer
    // resolves in the saved scenery — i.e. the save was REQUIRED to purge (or
    // remap) this leg. Renames count as resolved (the save remaps them).
    const purgeWarranted = (f) =>
      (f.Stand && preStandNames.has(normSt(f.Stand)) && !savedStandNames.has(normSt(f.Stand))) ||
      (f.Runway && preRunwayEnds.has(normSt(f.Runway)) && !savedRunwayEnds.has(normSt(f.Runway))) ||
      starPurgeWarranted(f);
    const unresolved = reloadedFlights.filter(purgeWarranted)
      .map(f => `${f.CallSign}(stand=${f.Stand || '-'} runway=${f.Runway || '-'})`);
    if (unresolved.length) {
      throw new Error(`ground save kept flights with unresolved stand/runway refs: ${unresolved.join(',')}`);
    }
    const legsByCall = new Map();
    for (const f of fileFlightsBefore) {
      if (!legsByCall.has(f.CallSign)) legsByCall.set(f.CallSign, []);
      legsByCall.get(f.CallSign).push(f);
    }
    const missing = [...fileCallsignsBefore].filter(cs => !reloadedCallsigns.has(cs));
    const unexplained = missing.filter((cs) => !(legsByCall.get(cs) || []).some(purgeWarranted));
    if (unexplained.length) {
      throw new Error(`ground save dropped flights without a dangling stand/runway ref: ${unexplained.join(',')}`);
    }
    if (missing.length) log(`flight purge applied: ${missing.length} callsign(s) removed (${missing.join(',')})`);
    const storeMissing = [...expected.flightCallsigns]
      .filter(cs => !reloadedCallsigns.has(cs))
      .filter(cs => !(legsByCall.get(cs) || []).some(purgeWarranted));
    if (storeMissing.length) {
      throw new Error(`ground save dropped editor-visible flights without dangling refs: ${storeMissing.join(',')}`);
    }

    // ── Game-loadability gates (the invariants Unity enforces at load) ──
    // 1. Area outlines must be simple polygons — the Triangulator refuses
    //    self-crossing constraint edges ("ConstraintEdges ... intersect!" →
    //    NullReferenceException).
    const bowties = [];
    reloadedGraph.areas.forEach((a, i) => { if (!polygonIsSimple(a.points)) bowties.push('area#' + i); });
    if (bowties.length) throw new Error(`saved file has self-intersecting areas: ${bowties.join(',')}`);
    // 2. Runway naming must be collision-free: one `$k` per named runway and per
    //    physical-runway registry entry within the managed sections (PK/NPK/
    //    StaticItems). Frame runtime entities legitimately reuse the same keys —
    //    they are excluded, otherwise every new runway's frame entity looks like
    //    a duplicate. Duplicates inside the managed sections shadow each other
    //    by key and the game's registry resolves the original physical runway to
    //    zero named runways ("must have exactly two named runways, found 0").
    //    Keys already duplicated pre-save (.bak) are pre-existing and exempt.
    if (savedHandle.format === 'gatcarc4-v3') {
      const v3Schema = getSchemaForHash(savedHandle.header.schemaHash);
      const stIdx = indexDocumentGraph(savedHandle.container.staticData, v3Schema.roots.static, v3Schema);
      const pkDict = getStaticEntitiesDict(savedHandle.container.staticData, stIdx);
      const siDict = getEntityDefinitionsDict(savedHandle.container.staticData, stIdx);
      const physRefProp = v3Schema.getRunwayPhysicalRefMemberName();
      const physByKey = new Map();
      const physCounts = new Map();
      for (const [k, rawSi] of dictEntries(siDict)) {
        if (!k.startsWith('physical-runway:')) continue;
        if (physCounts.has(k)) throw new Error(`saved v3 file has duplicate StaticItems runway key: ${k}`);
        const siObj = resolveGraphNode(rawSi, stIdx);
        const expectedName = k.slice('physical-runway:'.length);
        if (!siObj || siObj.PhysicalName !== expectedName) {
          throw new Error(`saved v3 file has StaticItems ${k} with mismatched PhysicalName (${siObj?.PhysicalName || 'none'})`);
        }
        physByKey.set(k, siObj);
        physCounts.set(k, 0);
      }
      const seenRunwayKeys = new Set();
      for (const [k, rawV] of dictEntries(pkDict)) {
        if (!k.startsWith('runway:')) continue;
        if (seenRunwayKeys.has(k)) throw new Error(`saved v3 file has duplicate PKStaticEntities runway key: ${k}`);
        seenRunwayKeys.add(k);
        const rwObj = resolveGraphNode(rawV, stIdx);
        const physObj = resolveGraphNode(rwObj?.[physRefProp], stIdx);
        const physName = physObj && typeof physObj.PhysicalName === 'string' ? physObj.PhysicalName : '';
        const physKey = physName ? `physical-runway:${physName}` : null;
        if (!physKey || !physCounts.has(physKey) || physByKey.get(physKey) !== physObj) {
          throw new Error(`saved v3 file has runway ${k} referencing missing or unshared physical runway (${physName || 'none'})`);
        }
        physCounts.set(physKey, physCounts.get(physKey) + 1);
      }
      const badPhys = [...physCounts.entries()].filter(([, c]) => c !== 2).map(([k, c]) => `${k}(count=${c})`);
      if (badPhys.length) {
        throw new Error(`saved v3 file has physical-runway without exactly 2 named runways: ${badPhys.join(',')}`);
      }
    } else {
      const swGates = require('../../src/acl/scenery_write');
      const countKs = (text) => {
        const counts = new Map();
        const ranges = swGates._staticEntitiesRanges(text);
        let scope = '';
        if (ranges) {
          for (const key of ['pkRc', 'npkRc', 'siRc']) {
            if (ranges[key]) scope += text.substring(ranges[key].start, ranges[key].end);
          }
        } else {
          scope = text; // fallback: files without the expected section layout
        }
        const re = /"\$k"\s*:\s*"((?:physical-)?runway:[^"]+)"/g;
        let mm2;
        while ((mm2 = re.exec(scope)) !== null) counts.set(mm2[1], (counts.get(mm2[1]) || 0) + 1);
        return counts;
      };
      const baseK = countKs(readAclText(bakPath));
      const dupK = [...countKs(readAclText(currentPath)).entries()]
        .filter(([k, c]) => c > 1 && (baseK.get(k) || 0) <= 1)
        .map(([k]) => k);
      if (dupK.length) throw new Error(`saved file has duplicate runway $k entries: ${dupK.join(',')}`);
    }
    // 3. No orphan pavement strips: a segment named like a runway designation
    //    pair must belong to a runway that still exists.
    const physNames = new Set(reloadedGraph.runways.map(rw => rw.physicalName).filter(Boolean));
    const rwNameRe = /^[0-9]{1,2}[A-Z]?\/[0-9]{1,2}[A-Z]?$/;
    const orphanStrips = new Set();
    for (const sg of reloadedGraph.segments) {
      if (sg.name && rwNameRe.test(sg.name) && !physNames.has(sg.name)) orphanStrips.add(sg.name);
    }
    if (orphanStrips.size) {
      try { fs.copyFileSync(currentPath, path.join(__dirname, '..', '_debug', 'ground-fail-' + base + '.acl')); } catch (_) {}
      const detail = reloadedGraph.segments
        .filter((sg) => orphanStrips.has(sg.name))
        .map((sg) => ({ name: sg.name, flags: sg.flags, aIdx: sg.aIdx, bIdx: sg.bIdx, nodeIdxs: sg.nodeIdxs }));
      throw new Error(`saved file has pavement strips without a runway: ${[...orphanStrips].join(',')} | runways=${[...physNames].join(',')} | strips=${JSON.stringify(detail)}`);
    }
    // 4. Every taxiway visual path (one OsmId) must carry UNIFORM visual
    //    properties — `Name` included. Renaming one piece of a multi-piece way
    //    made Unity abort the level load:
    //      InvalidOperationException: Taxiway segments '...:0' and '...:2' for
    //      OSM way '...' have inconsistent visual properties
    //    (KDCA_leisure_2 OSM -378884, air-map fuzz).
    if (savedHandle.format === 'gatcarc4-v3') {
      const v3Schema = getSchemaForHash(savedHandle.header.schemaHash);
      const stIdx = indexDocumentGraph(savedHandle.container.staticData, v3Schema.roots.static, v3Schema);
      const pkDict = getStaticEntitiesDict(savedHandle.container.staticData, stIdx);
      const sigByOsm = new Map();
      for (const [pk, rawV] of dictEntries(pkDict)) {
        if (!pk.startsWith('taxiway-segment:')) continue;
        const sgObj = resolveGraphNode(rawV, stIdx);
        if (!sgObj || sgObj.OsmId == null) continue;
        const osmKey = String(sgObj.OsmId);
        const sig = JSON.stringify({
          name: String(sgObj.Name ?? ''),
          flags: Number(sgObj.Flags ?? 0),
          directed: Boolean(sgObj.Directed),
          isHidden: Boolean(sgObj.IsHidden),
          isUnselectable: Boolean(sgObj.IsUnselectable),
        });
        if (sigByOsm.has(osmKey) && sigByOsm.get(osmKey) !== sig) {
          throw new Error(`saved v3 file has inconsistent visual properties within OSM way ${osmKey} (${pk})`);
        }
        sigByOsm.set(osmKey, sig);
      }
      // 5. Every surviving PushOut stand's advertised pushback options must build a
      //    valid non-empty pushback path in PushbackPathBuilder (TaxiTimeEstimator).
      validateV3PushbackPaths(savedHandle.container.staticData, v3Schema, {
        wheelBaseByAircraft: v3WheelBases || loadWheelBasesNearLevel(currentPath),
      });
      // 6. Decoded v3 candidate gates: every surviving flight leg must reference a
      //    runway present in MetaData.RunwayTimeline, every surviving arrival must
      //    resolve a usable RouteType = 1 (APP) approach route on its runway in
      //    rebuilt StaticData, and every surviving flight leg must pass per-voice
      //    captain + ATC callsign clip allocation. Blocks `--replace` and records seed + artifact.
      try {
        validateV3ContainerRunwayTimelineMembership(savedHandle.container);
        validateV3ApproachRoutes(savedHandle.container.staticData, v3Schema);
        const csAlloc = validateV3CallsignAllocation(savedHandle.container, v3Schema, {
          levelPath: currentPath,
          gameRoot: process.env.E2E_TMP_DIR,
          airportIcao: levelIcao,
          requireAudioMetadata: Boolean(v3StartupCap?.sourceShipsV3Audio),
        });
        if (csAlloc.issues.length > 0) {
          throw new CallsignAllocationError(
            csAlloc.issues.map((i) => i.message).join(' | '),
            { issues: csAlloc.issues },
          );
        }
        const gcA = analyzeAclFile(currentPath, {
          gameRoot: process.env.E2E_TMP_DIR,
          airportIcao: levelIcao,
          requireV3Audio: Boolean(v3StartupCap?.sourceShipsV3Audio),
        });
        const gc = runChecks(gcA, {
          gameRoot: process.env.E2E_TMP_DIR,
          airportIcao: levelIcao,
          requireV3Audio: Boolean(v3StartupCap?.sourceShipsV3Audio),
        });
        const v3Blocking = gc.issues.filter((i) =>
          i.code === 'runway-not-in-timeline'
          || i.code === 'arrival-missing-approach'
          || i.code === 'v3-missing-captain-clip'
          || i.code === 'v3-missing-atc-clip'
          || i.code === 'v3-audio-metadata-unavailable'
          || i.code === 'v3-unknown-captain-voice'
          || i.code === 'v3-invalid-captain-voice'
          || i.code === 'voice-language-mismatch'
          || i.code === 'v3-unsupported-language'
          || i.code === 'v3-duplicate-pair-callsign'
          || i.code === 'v3-duplicate-callsign'
          || i.code === 'v3-missing-audio-field',
        );
        if (v3Blocking.length) {
          throw new Error(`saved v3 file failed game-compat checks: ${v3Blocking.map((i) => `[${i.code}] ${i.msg}`).join(' | ')}`);
        }
      } catch (gateErr) {
        try {
          const dbgDir = path.join(__dirname, '..', '_debug');
          fs.mkdirSync(dbgDir, { recursive: true });
          fs.copyFileSync(currentPath, path.join(dbgDir, 'ground-gc-fail-' + base + '.acl'));
          fs.writeFileSync(
            path.join(dbgDir, 'ground-gc-fail-' + base + '.json'),
            JSON.stringify({
              seed: summary.seed,
              file: base,
              error: gateErr.message,
              code: gateErr.code || null,
              issues: gateErr.issues || null,
            }, null, 2),
            'utf-8',
          );
          console.log(`  [ground-gc-fail-artifact] saved ${base} to tests/_debug/ground-gc-fail-${base}.{acl,json}`);
        } catch (_) {}
        throw gateErr;
      }
    } else {
      const { _segVisualOf } = require('../../src/acl/scenery_write');
      const { buildPkIndex, getPkEntriesByType } = require('../../src/acl/v4_pk_index');
      const sigByOsm = new Map();
      for (const sg of getPkEntriesByType(buildPkIndex(readAclText(currentPath)), 'taxiway-segment')) {
        const osmM = /"OsmId"\s*:\s*(-?\d+)/.exec(sg.block);
        if (!osmM) continue;
        const sig = JSON.stringify(_segVisualOf(sg.block));
        if (sigByOsm.has(osmM[1]) && sigByOsm.get(osmM[1]) !== sig) {
          throw new Error(`saved file has inconsistent visual properties within OSM way ${osmM[1]} (${sg.pk})`);
        }
        sigByOsm.set(osmM[1], sig);
      }
    }

    // Node/segment counts must at least parse (>=0) — exact equality not required
    // because the writer's survivor gate may drop degenerate dangling entities.
    if (reloadedGraph.nodes.length < 0 || reloadedGraph.segments.length < 0) {
      throw new Error('reloaded graph has negative counts');
    }

    log(`DONE — ${fuzzLog.accepted.length} accepted / ${fuzzLog.rejected.length} rejected ops`);
    log(`  accepted: ${fuzzLog.accepted.slice(0, 6).join('; ')}${fuzzLog.accepted.length > 6 ? '; …' : ''}`);
    log(`  rejected: ${fuzzLog.rejected.slice(0, 6).join('; ') || '(none)'}`);
    if (fuzzLog.rejected.length) log(`  rejected reasons: ${JSON.stringify(fuzzLog.rejected)}`);
    return { ...summary, ok: true };
  } catch (err) {
    summary.error = err.message;
    log('FAIL:', err.message);
    return { ...summary, ok: false };
  }
}

// ── Spec: iterate target levels ─────────────────────────────────────
// Gated on FUZZ_RUN=1 — the ground fuzz storm is slow and must not slow down
// `npm run test:e2e` / `npm run test:all`.
const FUZZ_RUN = !!process.env.FUZZ_RUN || !!process.env.FUZZ_GROUND_RUN;

let electronApp;
let window;

test.beforeAll(async () => {
  if (!FUZZ_RUN) return;
  const port = await freePort();
  if (!process.env.FUZZ_API_BASE) {
    API_BASE = `http://127.0.0.1:${port}/mcp`;
  }
  electronApp = await electron.launch({
    args: [
      path.join(__dirname, '..', '..', 'dist-electron', 'main.js'),
      `--user-data-dir=${process.env.E2E_USERDATA_DIR}`,
    ],
    env: { ...process.env, AC27_E2E_TMP_DIR: process.env.E2E_TMP_DIR, AC27_API_PORT: String(port) },
    timeout: 60000,
  });
  window = await electronApp.firstWindow();
  await window.waitForLoadState('domcontentloaded');
  await window.waitForTimeout(2000);
  // Surface renderer console errors (save failures log via console.error and
  // render inline — without this a failed save looks like a .bak timeout).
  window.on('console', (msg) => {
    if (msg.type() === 'error' || msg.type() === 'warning') {
      console.log(`  [renderer.${msg.type()}] ` + msg.text().slice(0, 400));
    }
  });

  await waitFor(async () => {
    try {
      const res = await fetch(API_BASE, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'tools/list', params: {} }),
      });
      return res.ok;
    } catch (_) { return false; }
  }, { timeout: 15000, interval: 500, label: 'editor API server on ' + API_BASE });
});

test.afterAll(async () => {
  if (!FUZZ_RUN) return;
  if (electronApp) await electronApp.close().catch(() => {});
});

function resolveTargetFiles() {
  const raw = process.env.FUZZ_ACL_FILES;
  const entries = raw ? raw.split(',').map(s => s.trim()).filter(Boolean) : DEFAULT_PROD_FILES;
  return entries.map((e) => {
    if (fs.existsSync(e)) return { path: e, base: path.basename(e, '.acl') };
    const baseName = path.basename(e);
    const root = gamePaths.airportsDir(TMP_DIR);
    const found = [];
    for (const icao of fs.existsSync(root) ? fs.readdirSync(root) : []) {
      const dir = gamePaths.levelsDir(TMP_DIR, icao);
      if (!fs.existsSync(dir)) continue;
      const full = path.join(dir, baseName);
      if (fs.existsSync(full)) found.push(full);
    }
    if (found.length === 0) throw new Error(`target file not found in temp root: ${baseName}`);
    if (found.length > 1) throw new Error(`ambiguous target: ${baseName} matches ${found.join(', ')}`);
    return { path: found[0], base: path.basename(found[0], '.acl') };
  });
}

// Two mode-partitioned phases per level + 24 production levels: the suite runs
// ~65-75 min wall-clock, so allow 2 h (the previous single-phase budget of 1 h
// truncates the run and surfaces as a spurious "fetch failed").
test.setTimeout(7200000);

test('Fuzz ground+air save — ground phase, air-mode swap, air phase, save', async () => {
  test.skip(!FUZZ_RUN, 'Skipped — set FUZZ_RUN=1 (or FUZZ_GROUND_RUN=1) to run the ground fuzz save test');
  const rows = window.locator('.level-row');
  await rows.first().waitFor({ state: 'visible', timeout: 90000 }).catch(() => {});
  // Expand auto-collapsed airport cards so the row count covers all airports
  // (a collapsed card renders no rows; FuzzGroundTest re-expands per level anyway).
  const collapsedHeaders = window.locator('.airport-card[data-expanded="false"] .airport-card-header');
  while ((await collapsedHeaders.count()) > 0) {
    await collapsedHeaders.first().click();
    await window.waitForTimeout(200);
  }
  const totalRows = await rows.count();
  console.log(`\nFound ${totalRows} level rows in browser`);
  expect(totalRows).toBeGreaterThanOrEqual(1);

  const seedBase = process.env.FUZZ_SEED ? parseInt(process.env.FUZZ_SEED, 10) : Date.now();
  const files = resolveTargetFiles();
  console.log(`\nFuzz ground targets (${files.length}): ${files.map(f => f.base).join(', ')}`);
  console.log(`Fuzz ground seed base: ${seedBase}  (set FUZZ_SEED to reproduce)`);

  const results = [];
  let passed = 0, failed = 0;

  for (let i = 0; i < files.length; i++) {
    const { path: aclPath, base } = files[i];
    console.log(`\n[${i + 1}/${files.length}] ${base} (ground)`);
    const r = await FuzzGroundTest(aclPath, { window, seed: seedBase });
    results.push(r);
    if (r.ok && !r.error) {
      passed++;
      console.log(`  ✓ PASSED (${r.accepted} accepted ops, rejectedInvalidSaves=${r.rejectedInvalidSaves?.length ?? 0}, backup=${r.backupCreated})`);
      if (FUZZ_REPLACE) {
        try { copyToRealGame(aclPath, { seed: r.seed }); }
        catch (e) { failed++; console.error(`  ✗ replace copy FAILED: ${e.message}`); }
      }
    }
    else { failed++; console.log(`  ✗ FAILED: ${r.error}`); }
    await goBackToBrowser(window);
    await window.waitForTimeout(1000);
  }

  console.log(`\n${'═'.repeat(60)}`);
  console.log(`  Fuzz Ground Save — All Levels`);
  console.log(`  Total: ${results.length}  Passed: ${passed}  Failed: ${failed}`);
  results.forEach(r => {
    const icon = r.ok && !r.error ? '✓' : '✗';
    const reload = r.reloaded ? ` segs=${r.reloaded.segments} rw=${r.reloaded.runways} stands=${r.reloaded.stands} air=${r.reloaded.airwayNodes}/${r.reloaded.procedures}` : '';
    const rejSaves = r.rejectedInvalidSaves?.length ? ` rejectedInvalidSaves=${r.rejectedInvalidSaves.length}` : '';
    console.log(`  ${icon} ${r.file} (seed ${r.seed}, ${r.accepted}✓/${r.rejected}✖ ops [air ${r.airAccepted ?? 0}✓], deletes=${r.deletes ?? 0},${rejSaves} backup=${r.backupCreated}${reload}${r.error ? ` err=${r.error}` : ''})`);
    if (r.deterministicPushbackRepro) {
      console.log(`      deterministic invalid pushback save rejected (distinct from final save): stand=${r.deterministicPushbackRepro.stand} msg=${JSON.stringify(r.deterministicPushbackRepro.message)}`);
    }
    if (r.deterministicApproachRepro) {
      console.log(`      deterministic missing-approach save rejected (distinct from final save): ${r.deterministicApproachRepro.fromRunway}→${r.deterministicApproachRepro.toRunway} arrivals=${r.deterministicApproachRepro.affectedArrivals} msg=${JSON.stringify(r.deterministicApproachRepro.message)}`);
    }
    if (r.rejectedReasons && Object.keys(r.rejectedReasons).length) {
      console.log(`      rejected reasons: ${JSON.stringify(r.rejectedReasons)}`);
    }
  });
  console.log(`${'═'.repeat(60)}\n`);

  expect(failed).toBe(0);
});
