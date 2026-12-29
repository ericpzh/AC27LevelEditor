/**
 * Schema registry and canonical SHA-256 verification for GATCARC4 v3.
 *
 * Keys validation and type metadata directly off `header.schemaHash`.
 */
const { sha256 } = require('../framing');
const schema2bd31dff = require('./schema_2bd31dff.json');
const schemaCa34c2ab = require('./schema_ca34c2ab.json');
const schemaCdbc147d = require('./schema_cdbc147d.json');
const schemaEcf78707 = require('./schema_ecf78707.json');
const schema48e724d8 = require('./schema_48e724d8.json');
const schema4db0fe41 = require('./schema_4db0fe41.json');

const SCHEMA_HASH_2BD31DFF = '2bd31dff243a58d3cd57383c3cd14c696b25ab763109571d6c573903baa91b88';
const SCHEMA_HASH_CA34C2AB = 'ca34c2ab4444042a719e43df7896794fd87ceb05977556bd405dc51e59721510';
const SCHEMA_HASH_CDBC147D = 'cdbc147d1b263b5decbed2440db7111d0b5c29907483b684da06ac37c4bd595e';
const SCHEMA_HASH_ECF78707 = 'ecf78707229810626c3c9a93a9e0003ef2a6a98de1e36ad41675f5e1a05d044b';
const SCHEMA_HASH_48E724D8 = '48e724d833cc9130b07d3abaa14448faa2b68277dc21deb097008ab773fd196d';
const SCHEMA_HASH_4DB0FE41 = '4db0fe41581a5cb438aee27d5e4b097f979497d688bca4005a1fa88b98d5cc9e';

const TARGET_SCHEMA_HASH = SCHEMA_HASH_CA34C2AB;
const LATEST_SCHEMA_HASH = SCHEMA_HASH_4DB0FE41;
const BUNDLED_SCHEMAS = [
  [SCHEMA_HASH_2BD31DFF, schema2bd31dff],
  [SCHEMA_HASH_CA34C2AB, schemaCa34c2ab],
  [SCHEMA_HASH_CDBC147D, schemaCdbc147d],
  [SCHEMA_HASH_ECF78707, schemaEcf78707],
  [SCHEMA_HASH_48E724D8, schema48e724d8],
  [SCHEMA_HASH_4DB0FE41, schema4db0fe41],
];
const SUPPORTED_SCHEMA_HASHES = BUNDLED_SCHEMAS.map(([hash]) => hash);

class SchemaError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'SchemaError';
    Object.assign(this, details);
  }
}

class SchemaValidationError extends Error {
  constructor(document, path, reason) {
    super(`v3 schema validation failed in ${document} at ${path}: ${reason}`);
    this.name = 'SchemaValidationError';
    this.document = document;
    this.path = path;
    this.reason = reason;
  }
}

/**
 * Canonicalize a wire schema JSON object using the game's deterministic
 * lexicographic key-sorted compact JSON representation.
 */
function canonicalizeSchemaJson(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return '[' + value.map(canonicalizeSchemaJson).join(',') + ']';
  }
  const keys = Object.keys(value).sort();
  const entries = keys.map((k) => JSON.stringify(k) + ':' + canonicalizeSchemaJson(value[k]));
  return '{' + entries.join(',') + '}';
}

function computeSchemaHash(schemaObjOrBytes) {
  const bytes = Buffer.isBuffer(schemaObjOrBytes)
    ? schemaObjOrBytes
    : typeof schemaObjOrBytes === 'string'
      ? Buffer.from(schemaObjOrBytes, 'utf8')
      : Buffer.from(canonicalizeSchemaJson(schemaObjOrBytes), 'utf8');
  return sha256(bytes).toString('hex');
}

class CompiledSchema {
  constructor(hash, rawSchema) {
    this.hash = hash;
    this.raw = rawSchema;
    this.format = rawSchema.format;
    this.roots = rawSchema.roots;
    this.wire = rawSchema.wire;
    this.types = rawSchema.types;
    this._enumCache = new Map();
    this._memberNamesCache = new Map();
    this._assignableCache = new Map();
    this.plainRoots = new Set(Array.isArray(rawSchema.wire?.plainRoots) ? rawSchema.wire.plainRoots : []);
    this.externalAuthorities = Array.isArray(rawSchema.wire?.externalAuthorities)
      ? rawSchema.wire.externalAuthorities.slice()
      : [];
  }

  getType(typeName) {
    return Object.prototype.hasOwnProperty.call(this.types, typeName) ? this.types[typeName] : null;
  }

  hasType(typeName) {
    return this.getType(typeName) !== null;
  }

  hasMember(typeName, memberName) {
    const def = this.getType(typeName);
    return Boolean(def && def.members && Object.prototype.hasOwnProperty.call(def.members, memberName));
  }

  /**
   * True for v3 schemas (e.g. `ecf78707`+) that replace legacy `FixedTaxiNavigationPoint`
   * with typed `StandNavigationPoint`, `PushbackNavigationPoint`,
   * `RunwayEntryNavigationPoint`, and `RunwayExitNavigationPoint` entities.
   */
  usesTypedNavigationPoints() {
    return (
      this.hasType('ContextCross.Models.StandNavigationPoint') &&
      this.hasType('ContextCross.Models.PushbackNavigationPoint')
    );
  }

  /**
   * True for schemas (`48e724d8`+) that rename `StaticItems` / `*StaticItem` to
   * `EntityDefinitions` / `*Definition` (`FlightPlanDefinition`, `PhysicalRunwayDefinition`, etc.).
   */
  usesEntityDefinitions() {
    return this.hasMember('ContextCross.Saves.StaticField', 'EntityDefinitions');
  }

  /**
   * True for schemas (`4db0fe41`+) that merge `PKStaticEntities` and `NonPKStaticEntities`
   * into a single `StaticEntities` dictionary on `StaticField`.
   */
  usesMergedStaticEntities() {
    return this.hasMember('ContextCross.Saves.StaticField', 'StaticEntities');
  }

  /**
   * True for schemas (`4db0fe41`+) where `TaxiwayNode.Position`, `TaxiwaySegment.Nodes`,
   * `AirwaySegment.Nodes`, and `Area.NodePositions` are plain values/lists instead of `R3.ReactiveProperty`.
   */
  usesUnwrappedStaticGeometry() {
    return this.hasMember('ContextCross.Models.TaxiwayNode', 'Position');
  }

  /**
   * True for schemas (`48e724d8`+) where `LevelConfig` uses PascalCase (`AirportIcao`,
   * `BaseTime`, `EndTime`, `IsSurfaceRadarTrafficHidden`, `TutorialScenario`) and
   * `LevelMetaData.BaseTime` was removed.
   */
  usesPascalLevelConfig() {
    return this.hasMember('ContextCross.Saves.LevelConfig', 'BaseTime');
  }

  /**
   * True for schemas (`4db0fe41`+) where `FlightPlanDefinition` references an
   * `AircraftSpecification` object (`Specification`) instead of a plain `AircraftType` string.
   */
  usesFlightPlanSpecification() {
    return this.hasMember('ContextCross.Models.FlightPlanDefinition', 'Specification');
  }

  /**
   * Name of the primary static entities dictionary on `StaticField`
   * (`"StaticEntities"` in `4db0fe41`+, `"PKStaticEntities"` in older v3 schemas).
   */
  getStaticEntitiesFieldName() {
    return this.usesMergedStaticEntities() ? 'StaticEntities' : 'PKStaticEntities';
  }

  /**
   * Name of the definitions/items dictionary on `StaticField`
   * (`"EntityDefinitions"` in `48e724d8`+, `"StaticItems"` in older v3 schemas).
   */
  getEntityDefinitionsFieldName() {
    return this.usesEntityDefinitions() ? 'EntityDefinitions' : 'StaticItems';
  }

  /**
   * Concrete type name of static flight plan entries.
   */
  getFlightPlanStaticTypeName() {
    return this.usesEntityDefinitions()
      ? 'ContextCross.Models.FlightPlanDefinition'
      : 'ContextCross.Models.FlightPlanStaticItem';
  }

  /**
   * Concrete type name of static physical runway entries.
   */
  getPhysicalRunwayStaticTypeName() {
    return this.usesEntityDefinitions()
      ? 'ContextCross.Models.PhysicalRunwayDefinition'
      : 'ContextCross.Models.PhysicalRunwayStaticItem';
  }

  /**
   * Member name on runtime `FlightPlan` pointing to its static definition/item
   * (`"Definition"` in `48e724d8`+, `"StaticItem"` in older v3 schemas).
   */
  getFlightPlanRefMemberName() {
    return this.usesEntityDefinitions() ? 'Definition' : 'StaticItem';
  }

  /**
   * Member name on static `Runway` pointing to its physical runway definition/item.
   */
  getRunwayPhysicalRefMemberName() {
    return this.usesEntityDefinitions() ? 'PhysicalRunwayDefinition' : 'PhysicalRunwayStaticItem';
  }

  /**
   * True iff a slot of `typeName` requires an explicit `"$type"` discriminator
   * on inline JSON objects in graph documents.
   */
  isPolymorphicSlot(typeName) {
    const def = this.getType(typeName);
    if (!def || def.kind !== 'object') return false;
    return def.abstract === true || (Array.isArray(def.assignable) && def.assignable.length > 0);
  }

  /**
   * True iff a concrete type `concreteTypeName` can occupy a slot declared as `slotTypeName`.
   */
  isAssignableTo(concreteTypeName, slotTypeName) {
    const concreteDef = this.getType(concreteTypeName);
    if (!concreteDef || concreteDef.kind !== 'object' || concreteDef.abstract === true) {
      return false;
    }
    if (concreteTypeName === slotTypeName) return true;
    const slotDef = this.getType(slotTypeName);
    if (!slotDef || slotDef.kind !== 'object') return false;
    let set = this._assignableCache.get(slotTypeName);
    if (!set) {
      set = new Set(Array.isArray(slotDef.assignable) ? slotDef.assignable : []);
      this._assignableCache.set(slotTypeName, set);
    }
    return set.has(concreteTypeName);
  }

  getMemberNames(typeName) {
    let names = this._memberNamesCache.get(typeName);
    if (!names) {
      const def = this.getType(typeName);
      names = def && def.members ? Object.keys(def.members) : [];
      this._memberNamesCache.set(typeName, names);
    }
    return names;
  }

  getEnumValuesBigIntSet(typeName) {
    let set = this._enumCache.get(typeName);
    if (!set) {
      const def = this.getType(typeName);
      set = new Set();
      if (def && def.values) {
        for (const v of Object.values(def.values)) {
          set.add(BigInt(v));
        }
      }
      this._enumCache.set(typeName, set);
    }
    return set;
  }
}

const REGISTRY = new Map();

(function registerBuiltInSchemas() {
  for (const [expectedHash, rawSchema] of BUNDLED_SCHEMAS) {
    const actualHash = computeSchemaHash(rawSchema);
    if (actualHash !== expectedHash) {
      throw new SchemaError(
        `Bundled v3 schema hash mismatch: expected ${expectedHash}, computed ${actualHash}`
      );
    }
    REGISTRY.set(expectedHash, new CompiledSchema(expectedHash, rawSchema));
  }
})();

function getSchemaForHash(schemaHash) {
  if (typeof schemaHash !== 'string' || !schemaHash) {
    throw new SchemaError(`GATCARC4 v3: missing or non-string header schemaHash (${String(schemaHash)})`, {
      schemaHash,
    });
  }
  const compiled = REGISTRY.get(schemaHash);
  if (!compiled) {
    throw new SchemaError(
      `GATCARC4 v3: unsupported schemaHash "${schemaHash}" (supported: ${[...REGISTRY.keys()].join(', ')})`,
      { schemaHash }
    );
  }
  return compiled;
}

module.exports = {
  TARGET_SCHEMA_HASH,
  LATEST_SCHEMA_HASH,
  SUPPORTED_SCHEMA_HASHES,
  SCHEMA_HASH_2BD31DFF,
  SCHEMA_HASH_CA34C2AB,
  SCHEMA_HASH_CDBC147D,
  SCHEMA_HASH_ECF78707,
  SCHEMA_HASH_48E724D8,
  SCHEMA_HASH_4DB0FE41,
  SchemaError,
  SchemaValidationError,
  CompiledSchema,
  canonicalizeSchemaJson,
  computeSchemaHash,
  getSchemaForHash,
};
