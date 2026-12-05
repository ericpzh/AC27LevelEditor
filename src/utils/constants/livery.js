// ─── Livery constants (P1.1) ───
// Own-pack + hardcoded short-code table + manifest builder. No scan, no cache.

export const OWN_PACK_NAME = 'AC27 Custom Liveries';

export const SHORT_CODE_TO_PLANE_ID = {
  A19N: 'AIRBUS A-319neo',
  A20N: 'AIRBUS A-320neo',
  A21N: 'AIRBUS A-321neo',
  A319: 'AIRBUS A-319ceo',
  A320: 'AIRBUS A-320ceo',
  A332: 'AIRBUS A-330-200',
  A332P2F: 'AIRBUS A-330-200P2F',
  A333: 'AIRBUS A-330-300',
  A359: 'AIRBUS A-350-900',
  A388: 'AIRBUS A-380-800',
  B38M: 'BOEING 737 MAX 8',
  B738: 'BOEING 737-800',
  B738BCF: 'BOEING 737-800BCF',
  B748: 'BOEING 747-8I',
  B77L: 'BOEING 777-200LRF',
  B77W: 'BOEING 777-300ER',
  B789: 'BOEING 787-9',
  CRJ7: 'BOMBARDIER CRJ700',
  CRJ9: 'BOMBARDIER CRJ900',
  C750: 'CESSNA CITATION X',
  C919: 'COMAC C-919',
  E170: 'EMBRAER E-JET 170',
  E190: 'EMBRAER E-JET 190',
  GLF6: 'GULFSTREAM 650',
};

export const PLANE_ID_TO_SHORT_CODE = Object.fromEntries(
  Object.entries(SHORT_CODE_TO_PLANE_ID).map(([k, v]) => [v, k]),
);

// Plane ids with an extractable HD model (mirrors scripts/extract-aircraft-models.py
// PLANES). The painter's 3D-preview button is hidden for anything else — the
// Cessna Citation X ships no HD mesh in the game's assets.
export const MODEL_3D_PLANE_IDS = [
  'AIRBUS A-319ceo', 'AIRBUS A-319neo', 'AIRBUS A-320ceo', 'AIRBUS A-320neo',
  'AIRBUS A-321neo', 'AIRBUS A-330-200', 'AIRBUS A-330-200P2F', 'AIRBUS A-330-300',
  'AIRBUS A-350-900', 'AIRBUS A-380-800',
  'BOEING 737 MAX 8', 'BOEING 737-800', 'BOEING 737-800BCF', 'BOEING 747-8I',
  'BOEING 777-200LRF', 'BOEING 777-300ER',
  'BOEING 787-9', 'BOMBARDIER CRJ700', 'BOMBARDIER CRJ900', 'COMAC C-919',
  'EMBRAER E-JET 170', 'EMBRAER E-JET 190', 'GULFSTREAM 650',
];
const MODEL_3D_SET = new Set(MODEL_3D_PLANE_IDS);
export function has3DModel(planeId) {
  return MODEL_3D_SET.has(String(planeId || ''));
}

// 3D→flat region glow: clicking the 3D preview highlights the flat region its
// hit UV falls in. DISABLED — the atlas is packed for texture efficiency, not by
// anatomy, so the highlighted region often doesn't match the part the user
// clicked (the tail fin's two sides sit at opposite ends of the atlas). Panel
// Lock (dead-space clip) is independent of this and stays on. Flip to true to
// revive; the painter + 3D-preview wiring is intact behind the flag.
export const UV_GLOW_ENABLED = false;

// Manufacturer words prefixed to the game's aircraft type ids.
const AIRCRAFT_MANUFACTURERS = ['AIRBUS', 'BOEING', 'BOMBARDIER', 'EMBRAER', 'CESSNA', 'GULFSTREAM', 'COMAC'];

// Compact display label for an aircraft type: drops the manufacturer word
// ("AIRBUS A-320neo" → "A-320neo"). A remainder that is only digits
// ("GULFSTREAM 650" → "650") is left whole; anything unrecognized passes through.
export function shortAircraftType(planeId) {
  const s = String(planeId == null ? '' : planeId).trim();
  const m = /^([A-Z]+)\s+(.+)$/.exec(s);
  if (m && AIRCRAFT_MANUFACTURERS.includes(m[1])) {
    const rest = m[2].trim();
    if (rest && !/^\d+$/.test(rest)) return rest;
  }
  return s;
}

// Free-form folder names: anything filesystem-safe. Excludes Windows-reserved
// characters (< > : " / \ | ? *) + control chars, rejects leading/trailing
// dots/spaces (Windows mangles those), caps at 64 chars. Path traversal is
// additionally rejected by containmentCheck in electron/livery.js — the folder
// is used verbatim and is NOT parsed back into parts.
export const LIVERY_FOLDER_SAFE_RE = /^(?![.\s])(?!.*[.\s]$)(?!.*[<>:"/\\|?*\x00-\x1f]).{1,64}$/;

export const TEXTURE_SIZE = 2048;

// Horizontal space (texture px) between the panels of a multi-image aircraft
// (A388/B38M). Only applied when a type's built-in default livery carries more
// than one paintable BaseMap. Mirrors the gap used by LiveryCanvas.
export const PANEL_GAP = 128;

// On-disk BaseMap file name for a painted panel. Single-part liveries keep the
// legacy `base.png`; multi-image types use the game's own `base_<Part>.png`
// convention (base_Fuselage.png + base_Wing.png / base_Wingtip.png).
// Mirrors electron/livery.js:baseFileName.
export function baseFileName(partName, totalParts) {
  if (!totalParts || totalParts <= 1) return 'base.png';
  const safe = String(partName || '').replace(/[^A-Za-z0-9]/g, '');
  return safe ? `base_${safe}.png` : 'base.png';
}

// Conventional default name suggested in the Save As dialog (the layout the
// game's own reference pack uses). Purely a label — nothing is ever parsed
// back out of a folder name.
export function folderFor(planeId, airline) {
  const shortCode = PLANE_ID_TO_SHORT_CODE[planeId] || planeId;
  return `${shortCode}_${airline}`;
}

// Livery variant discriminator. The game's built-in airline manifests all
// carry `variant: "default"`; a variant is folded into the manifest id so
// several liveries can share one folder/airline (future: "retro", "special"…).
// Missing/empty ⇒ the default, so a manifest written before this field existed
// round-trips unchanged (only gaining the explicit key).
export const DEFAULT_LIVERY_VARIANT = 'default';

// Normalize a variant to a safe manifest token: lowercase [a-z0-9_]. Empty,
// missing or fully-unsafe input falls back to the default — the id must never
// end up empty or carry path-unsafe characters.
export function normalizeLiveryVariant(variant) {
  const v = String(variant == null ? '' : variant).trim().toLowerCase()
    .replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  return v || DEFAULT_LIVERY_VARIANT;
}

// Build the game's livery manifest. `parts` (when given) is an ordered list of
// `{partName, fileName}` BaseMap bindings — one per painted panel; otherwise a
// single part from `partName`/`base.png` is emitted. Mirrors electron/livery.js.
export function buildManifest({ folder, shortCode, airline, targetPlaneId, partName, parts, targetModelVer, variant }) {
  // Mirrors electron/livery.js: sanitize free-form folders for the id.
  const safeId = String(folder).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'livery';
  // Must match the aircraft's built-in model version (C919 is 2, the rest 1)
  // or the game flags the livery as broken. The renderer has no fs access,
  // so the main process resolves this from the built-in manifest and the
  // renderer copy just carries an explicit value through; default '1'.
  const ver = targetModelVer == null || targetModelVer === '' ? '1' : String(targetModelVer);
  // Variant is part of the id (folder + variant), so distinct variants of the
  // same folder never collide. Mirrors electron/livery.js.
  const v = normalizeLiveryVariant(variant);
  const manifestParts = Array.isArray(parts) && parts.length
    ? parts.map(p => ({
      partName: (p && p.partName) || 'Body',
      textures: [{ property: 'BaseMap', fileName: (p && p.fileName) || 'base.png' }],
    }))
    : [{ partName: partName || 'Body', textures: [{ property: 'BaseMap', fileName: 'base.png' }] }];
  return {
    id: `${safeId}_${v}`,
    name: `${shortCode} ${airline} Default Livery`,
    airline,
    variant: v,
    targetPlaneId,
    liveryType: 'airline',
    liverySource: 'user',
    targetModelVer: ver,
    parts: manifestParts,
  };
}
