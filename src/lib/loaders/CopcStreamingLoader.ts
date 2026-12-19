import type { Copc as CopcType } from 'copc';
import { Copc, Getter, Hierarchy } from 'copc';
import proj4 from 'proj4';
import type { CachedNode, NodeKey, StreamingLoaderEvent, StreamingLoaderEventHandler, StreamingLoaderOptions, StreamingProgressEvent, ViewportInfo } from './streaming-types';
import type { AttributeArray, ExtraPointAttributes, PointCloudData, PointNodeRange } from './types';
import type { PointCloudBounds } from '../core/types';
import { type BudgetCandidate, clampLatLng, compareNodePriority, loadedKeysWithinBudget, nodeLoadPriority, VIEWPORT_BUFFER_FACTOR } from '../utils/helpers';
import { fittedCapacity, grownCapacity, initialCapacity, resizedArray } from './pointBuffers';
import { createAttributeArray, DIMENSION_CONFIGS, type PointBuffers, writeDecodedPoints } from './lazDecode';
import { decodeLaz } from './lazDecodePool';

/**
 * Source type for streaming loader - can be URL, File, or ArrayBuffer
 */
export type StreamingSource = string | File | ArrayBuffer;

/**
 * Creates a getter function from an ArrayBuffer for copc.js
 * Uses subarray for better performance (no copy, just a view)
 */
function createBufferGetter(buffer: ArrayBuffer): Getter {
  const uint8 = new Uint8Array(buffer);
  return async (begin: number, end: number): Promise<Uint8Array> => {
    // Use subarray for performance - creates a view without copying
    // Then create a copy since copc.js might modify the data
    return new Uint8Array(uint8.subarray(begin, end));
  };
}

/**
 * Range-request getter for copc.js whose requests stop when `signal` aborts.
 */
function createHttpGetter(url: string, signal: AbortSignal): Getter {
  return async (begin: number, end: number): Promise<Uint8Array> => {
    if (begin < 0 || end < 0 || begin > end) throw new Error('Invalid range');
    const response = await fetch(url, { headers: { Range: `bytes=${begin}-${end - 1}` }, signal });
    if (!response.ok) {
      throw new Error(`Failed to fetch ${url}: ${response.status} ${response.statusText}`);
    }
    return new Uint8Array(await response.arrayBuffer());
  };
}

/**
 * Extracts the PROJCS section from a WKT string (handles COMPD_CS)
 */
function extractProjcsFromWkt(wkt: string): string {
  if (wkt.startsWith('COMPD_CS[')) {
    const projcsStart = wkt.indexOf('PROJCS[');
    if (projcsStart === -1) return wkt;

    let depth = 0;
    let projcsEnd = projcsStart;
    for (let i = projcsStart; i < wkt.length; i++) {
      if (wkt[i] === '[') depth++;
      if (wkt[i] === ']') {
        depth--;
        if (depth === 0) {
          projcsEnd = i + 1;
          break;
        }
      }
    }
    return wkt.substring(projcsStart, projcsEnd);
  }
  return wkt;
}

/**
 * Detects if the WKT uses feet as the linear unit
 */
function getVerticalUnitConversionFactor(wkt: string): number {
  const FEET_TO_METERS = 0.3048;
  const US_SURVEY_FEET_TO_METERS = 0.3048006096012192;

  const wktLower = wkt.toLowerCase();

  if (wktLower.includes('us survey foot') ||
      wktLower.includes('us_survey_foot') ||
      wktLower.includes('foot_us')) {
    return US_SURVEY_FEET_TO_METERS;
  }

  const footPatterns = [
    /unit\s*\[\s*"foot/i,
    /unit\s*\[\s*"international foot/i,
    /,\s*foot\s*\]/i,
    /"ft"/i,
  ];

  for (const pattern of footPatterns) {
    if (pattern.test(wkt)) {
      return FEET_TO_METERS;
    }
  }

  return 1.0;
}

/**
 * Default options for streaming loader
 */
const DEFAULT_OPTIONS: Required<StreamingLoaderOptions> = {
  pointBudget: 5_000_000,
  maxConcurrentRequests: 8,
  viewportDebounceMs: 100,
  minDetailZoom: 10,
  maxOctreeDepth: 20,
  maxSubtreesPerViewport: 60, // Not used by COPC, but required by interface
  useWorkers: false,
};

/**
 * Streams COPC point cloud data on-demand based on viewport.
 * Loads coarse-to-fine, center-first within each depth, and respects point budget.
 * Supports both URL and local file (File/ArrayBuffer) sources.
 */
export class CopcStreamingLoader {
  private _originalSource: StreamingSource;
  private _source: Getter | null = null;
  /** Aborts in-flight requests on destroy(). */
  private readonly _abort = new AbortController();
  private _copc: CopcType | null = null;
  private _options: Required<StreamingLoaderOptions>;

  // Hierarchy cache - loaded on-demand per page
  private _hierarchyPages: Map<string, Hierarchy.Subtree> = new Map();
  private _loadedHierarchyKeys: Set<string> = new Set();
  private _rootHierarchyPage: Hierarchy.Page | null = null;

  // Node cache - tracks all known nodes and their state
  private _nodeCache: Map<string, CachedNode> = new Map();

  // Point data buffers
  /** Points the buffers have room for. Grows as points load and shrinks on eviction. */
  private _capacity: number = 0;
  private _positions: Float32Array | null = null;
  private _colors: Uint8Array | null = null;
  private _intensities: Float32Array | null = null;
  private _classifications: Uint8Array | null = null;
  private _extraAttributes: ExtraPointAttributes = {};
  private _coordinateOrigin: [number, number, number] = [0, 0, 0];
  private _bounds: PointCloudBounds | null = null;

  // Loading state
  private _loadingQueue: CachedNode[] = [];
  private _activeRequests: number = 0;
  /**
   * Points of the nodes still downloading or decoding. They count against the point budget,
   * but their buffer space is only reserved once decoded and written in the same task, so a
   * failed load never leaves a hole beneath later nodes, and no reserved range is drawn
   * before it is written.
   */
  private _unreservedPoints: number = 0;
  private _paused = false;
  /** Nodes kept by {@link loadRegion}: never evicted or reset. */
  private _pinnedKeys: Set<string> = new Set();
  /** True while {@link loadRegion} owns the buffers' free space. */
  private _regionLoading = false;
  private _totalLoadedPoints: number = 0;
  private _totalLoadedNodes: number = 0;
  private _isInitialized: boolean = false;

  // Coordinate transformation
  private _transformer: ((coord: [number, number]) => [number, number]) | null = null;
  /** proj4 definition `_transformer` was built from, for decode workers to build their own. */
  private _projection: string | null = null;
  private _verticalUnitFactor: number = 1.0;
  private _needsTransform: boolean = false;

  // Point format info
  private _hasColor: boolean = false;
  private _totalPointsInFile: number = 0;
  private _octreeCube: number[] = [];
  private _spacing: number = 0;
  private _spacingInMeters: number = 0;

  // Extra dimensions detection
  private _availableDimensions: Set<string> = new Set();
  private _dimensionsDetected: boolean = false;

  // Events
  private _eventHandlers: Map<StreamingLoaderEvent, Set<StreamingLoaderEventHandler>> = new Map();

  // Batched layer update
  private _pendingLayerUpdate: boolean = false;
  /** First point written since the last layer update, so the layer only rebuilds what changed */
  private _changedFrom: number = 0;
  private _updateBatchTimeout: ReturnType<typeof setTimeout> | null = null;
  private _onPointsLoaded?: (data: PointCloudData) => void;
  // Set by destroy(); in-flight node loads check it after every await.
  private _destroyed = false;

  /**
   * Creates a new CopcStreamingLoader instance.
   *
   * @param source - URL string, File object, or ArrayBuffer
   * @param options - Streaming options
   */
  constructor(source: StreamingSource, options?: StreamingLoaderOptions) {
    this._originalSource = source;
    this._options = { ...DEFAULT_OPTIONS, ...options };
  }

  /**
   * Initializes the COPC file - reads header and root hierarchy.
   * Must be called before any loading operations.
   *
   * @param signal - Aborts the initial requests; the loader can't be used afterwards
   * @returns Initial info about the point cloud
   */
  async initialize(signal?: AbortSignal): Promise<{
    bounds: PointCloudBounds;
    totalPoints: number;
    hasRGB: boolean;
    spacing: number;
  }> {
    // Setup source - URL string or Getter for local files
    if (typeof this._originalSource === 'string') {
      // URL source. Requests are aborted by destroy(), or by `signal` while initializing.
      const url = this._originalSource;
      this._source = createHttpGetter(url, this._abort.signal);
      const abortLoader = () => this._abort.abort();
      signal?.throwIfAborted();
      signal?.addEventListener('abort', abortLoader);
      try {
        this._copc = await Copc.create(this._source);
      } catch (error) {
        // Check if this is likely a CORS error
        if (error instanceof TypeError && error.message === 'Failed to fetch') {
          throw new Error(
            `Failed to fetch from URL. This is likely a CORS (Cross-Origin Resource Sharing) error. ` +
            `The server at "${new URL(url, window.location.href).hostname}" doesn't allow requests from this origin. ` +
            `Solutions: (1) Download the file locally and load it as a file, ` +
            `(2) Use a CORS proxy, or (3) Host the file on a CORS-enabled server.`
          );
        }
        throw error;
      } finally {
        signal?.removeEventListener('abort', abortLoader);
      }
    } else if (this._originalSource instanceof File) {
      // File source - read into buffer first
      const buffer = await this._originalSource.arrayBuffer();
      this._source = createBufferGetter(buffer);
      this._copc = await Copc.create(this._source);
    } else {
      // ArrayBuffer source
      this._source = createBufferGetter(this._originalSource);
      this._copc = await Copc.create(this._source);
    }

    const { header, info } = this._copc;

    // Store root hierarchy page for later traversal
    this._rootHierarchyPage = info.rootHierarchyPage;
    this._octreeCube = info.cube;
    this._spacing = info.spacing;
    this._totalPointsInFile = header.pointCount;

    // Check if color data is available
    const colorFormats = [2, 3, 5, 7, 8, 10];
    this._hasColor = colorFormats.includes(header.pointDataRecordFormat);

    // Setup coordinate transformation if WKT is available
    if (this._copc.wkt) {
      try {
        const wktToUse = extractProjcsFromWkt(this._copc.wkt);
        const projConverter = proj4(wktToUse, 'EPSG:4326');
        this._transformer = (coord: [number, number]) =>
          projConverter.forward(coord) as [number, number];
        this._projection = wktToUse;
        this._needsTransform = true;
        this._verticalUnitFactor = getVerticalUnitConversionFactor(this._copc.wkt);
      } catch (e) {
        console.warn('Failed to setup coordinate transformation:', e);
      }
    } else {
      // No WKT - try to detect coordinate system based on coordinate ranges
      const minX = header.min[0];
      const minY = header.min[1];
      const maxX = header.max[0];
      const maxY = header.max[1];

      // Detect if coordinates are likely in a projected system
      let detectedEPSG: string | null = null;

      // Polish coordinate systems (EPSG:2176-2180)
      // EPSG:2180 (Poland CS92): X: ~170,000-860,000, Y: ~140,000-780,000
      if (minX >= 100000 && maxX <= 900000 && minY >= 100000 && maxY <= 800000) {
        detectedEPSG = 'EPSG:2180';
      }

      // Try to setup transformation with detected EPSG
      if (detectedEPSG) {
        try {
          const projConverter = proj4(detectedEPSG, 'EPSG:4326');
          this._transformer = (coord: [number, number]) =>
            projConverter.forward(coord) as [number, number];
          this._projection = detectedEPSG;
          this._needsTransform = true;
        } catch (e) {
          console.warn(`Failed to setup coordinate transformation from ${detectedEPSG}:`, e);
        }
      }
    }

    // Calculate bounds
    if (this._needsTransform && this._transformer) {
      const [rawMinLng, rawMinLat] = this._transformer([header.min[0], header.min[1]]);
      const [rawMaxLng, rawMaxLat] = this._transformer([header.max[0], header.max[1]]);

      // Clamp transformed coordinates to valid WGS84 range
      const [minLng, minLat] = clampLatLng(rawMinLng, rawMinLat, 'header bounds min');
      const [maxLng, maxLat] = clampLatLng(rawMaxLng, rawMaxLat, 'header bounds max');

      this._bounds = {
        minX: Math.min(minLng, maxLng),
        minY: Math.min(minLat, maxLat),
        minZ: header.min[2] * this._verticalUnitFactor,
        maxX: Math.max(minLng, maxLng),
        maxY: Math.max(minLat, maxLat),
        maxZ: header.max[2] * this._verticalUnitFactor,
      };
    } else {
      this._bounds = {
        minX: header.min[0],
        minY: header.min[1],
        minZ: header.min[2],
        maxX: header.max[0],
        maxY: header.max[1],
        maxZ: header.max[2],
      };
    }

    // Coordinate origin is the center of the bounding box
    this._coordinateOrigin = [
      (this._bounds.minX + this._bounds.maxX) / 2,
      (this._bounds.minY + this._bounds.maxY) / 2,
      0,
    ];

    // Convert spacing to meters. When the source CRS is geographic (lng/lat
    // in degrees), info.spacing is in degrees and must be converted before it
    // can be compared to screen ground resolution in meters. We detect a
    // geographic source as one where no projection transformation was set up
    // and the header bounds fall within valid lng/lat ranges.
    const looksGeographic =
      !this._needsTransform &&
      Math.abs(header.min[0]) <= 180 &&
      Math.abs(header.max[0]) <= 180 &&
      Math.abs(header.min[1]) <= 90 &&
      Math.abs(header.max[1]) <= 90;
    if (looksGeographic) {
      const centerLat = (this._bounds.minY + this._bounds.maxY) / 2;
      const metersPerDegreeLng = 111320 * Math.cos((centerLat * Math.PI) / 180);
      this._spacingInMeters = this._spacing * Math.max(metersPerDegreeLng, 1);
    } else {
      this._spacingInMeters = this._spacing;
    }

    this._allocateBuffers();

    this._isInitialized = true;

    return {
      bounds: this._bounds,
      totalPoints: this._totalPointsInFile,
      hasRGB: this._hasColor,
      spacing: this._spacingInMeters,
    };
  }

  /**
   * Allocates the buffers at their starting capacity; they grow as points load.
   */
  private _allocateBuffers(): void {
    const capacity = initialCapacity(this._options.pointBudget);
    this._positions = new Float32Array(capacity * 3);
    this._intensities = new Float32Array(capacity);
    this._classifications = new Uint8Array(capacity);
    if (this._hasColor) {
      this._colors = new Uint8Array(capacity * 4);
    }
    this._capacity = capacity;
  }

  /**
   * Reallocates the buffers to hold `capacity` points, keeping every reserved point. Only
   * safe between writes: loads look the buffers up when they copy points in.
   */
  private _resizeBuffers(capacity: number): void {
    const keep = this._totalLoadedPoints;
    this._positions = resizedArray(this._positions!, capacity * 3, keep * 3);
    this._intensities = resizedArray(this._intensities!, capacity, keep);
    this._classifications = resizedArray(this._classifications!, capacity, keep);
    if (this._colors) {
      this._colors = resizedArray(this._colors, capacity * 4, keep * 4);
    }
    for (const [name, arr] of Object.entries(this._extraAttributes)) {
      this._extraAttributes[name] = resizedArray(arr, capacity, keep);
    }
    this._capacity = capacity;
  }

  /** Grows the buffers, if needed, to hold `needed` points. */
  private _ensureCapacity(needed: number): void {
    const capacity = grownCapacity(this._capacity, needed, this._options.pointBudget);
    if (capacity !== this._capacity) {
      this._resizeBuffers(capacity);
    }
  }

  /** Shrinks the buffers once they are oversized for the loaded points or the budget. */
  private _fitCapacity(): void {
    const capacity = fittedCapacity(this._capacity, this._totalLoadedPoints, this._options.pointBudget);
    if (capacity !== this._capacity) {
      this._resizeBuffers(capacity);
      // The layer holds views of the old buffers until it's updated.
      this._scheduleLayerUpdate();
    }
  }

  /**
   * Gets the octree spacing value in meters (useful for ViewportManager).
   * Always returned in meters even when the source CRS is geographic.
   */
  getSpacing(): number {
    return this._spacingInMeters;
  }

  /**
   * Parses a node key string to array format.
   *
   * @param key - Node key in format "depth-x-y-z"
   * @returns NodeKey array [depth, x, y, z]
   */
  private _parseNodeKey(key: string): NodeKey {
    const parts = key.split('-').map(Number);
    return [parts[0], parts[1], parts[2], parts[3]];
  }

  /**
   * Calculates the bounding box of an octree node.
   *
   * @param key - Node key [depth, x, y, z]
   * @returns Node bounds in source CRS and WGS84
   */
  private _calculateNodeBounds(key: NodeKey): {
    bounds: PointCloudBounds;
    boundsWgs84: PointCloudBounds;
  } {
    const [depth, x, y, z] = key;

    // Root cube from copc.info.cube: [minX, minY, minZ, maxX, maxY, maxZ]
    const cube = this._octreeCube;
    const cubeMinX = cube[0];
    const cubeMinY = cube[1];
    const cubeMinZ = cube[2];
    const cubeMaxX = cube[3];

    const cubeSize = cubeMaxX - cubeMinX; // Assuming cubic octree

    // Each level subdivides by 2 in each dimension
    const scale = 1 / Math.pow(2, depth);
    const nodeSize = cubeSize * scale;

    const minX = cubeMinX + x * nodeSize;
    const minY = cubeMinY + y * nodeSize;
    const minZ = cubeMinZ + z * nodeSize;

    const bounds: PointCloudBounds = {
      minX,
      minY,
      minZ,
      maxX: minX + nodeSize,
      maxY: minY + nodeSize,
      maxZ: minZ + nodeSize,
    };

    // Transform to WGS84 for viewport intersection
    let boundsWgs84 = bounds;
    if (this._needsTransform && this._transformer) {
      const [rawSwLng, rawSwLat] = this._transformer([minX, minY]);
      const [rawNeLng, rawNeLat] = this._transformer([minX + nodeSize, minY + nodeSize]);

      // Clamp transformed coordinates to valid WGS84 range
      const [sw_lng, sw_lat] = clampLatLng(rawSwLng, rawSwLat, 'node bounds SW');
      const [ne_lng, ne_lat] = clampLatLng(rawNeLng, rawNeLat, 'node bounds NE');

      boundsWgs84 = {
        minX: Math.min(sw_lng, ne_lng),
        minY: Math.min(sw_lat, ne_lat),
        minZ: minZ * this._verticalUnitFactor,
        maxX: Math.max(sw_lng, ne_lng),
        maxY: Math.max(sw_lat, ne_lat),
        maxZ: (minZ + nodeSize) * this._verticalUnitFactor,
      };
    }

    return { bounds, boundsWgs84 };
  }

  /**
   * Checks if a node's bounds intersect the viewport.
   * Adds a buffer around viewport to catch edge/corner nodes.
   *
   * @param nodeBounds - Node bounds in WGS84
   * @param viewport - Current viewport info
   * @returns True if bounds intersect
   */
  private _boundsIntersectsViewport(
    nodeBounds: PointCloudBounds,
    viewport: ViewportInfo
  ): boolean {
    const [west, south, east, north] = viewport.bounds;

    // Add a buffer around viewport to catch edge/corner nodes
    // This helps with:
    // 1. Tilted views where getBounds() underestimates visible area
    // 2. Nodes at the edge that might be partially visible
    const width = east - west;
    const height = north - south;
    const bufferX = width * VIEWPORT_BUFFER_FACTOR;
    const bufferY = height * VIEWPORT_BUFFER_FACTOR;

    const bufferedWest = west - bufferX;
    const bufferedEast = east + bufferX;
    const bufferedSouth = south - bufferY;
    const bufferedNorth = north + bufferY;

    return !(
      nodeBounds.maxX < bufferedWest ||
      nodeBounds.minX > bufferedEast ||
      nodeBounds.maxY < bufferedSouth ||
      nodeBounds.minY > bufferedNorth
    );
  }

  /**
   * Calculates node priority based on distance from viewport center.
   * Lower values = higher priority (closer to center).
   *
   * @param nodeBounds - Node bounds in WGS84
   * @param viewport - Current viewport info
   * @returns Priority value (distance from center)
   */
  private _calculateNodePriority(
    nodeBounds: PointCloudBounds,
    viewport: ViewportInfo
  ): number {
    const nodeCenterX = (nodeBounds.minX + nodeBounds.maxX) / 2;
    const nodeCenterY = (nodeBounds.minY + nodeBounds.maxY) / 2;

    const dx = nodeCenterX - viewport.center[0];
    const dy = nodeCenterY - viewport.center[1];

    return Math.sqrt(dx * dx + dy * dy);
  }

  /**
   * Ensures the hierarchy page containing a node key is loaded.
   *
   * @param nodeKey - Node key to ensure hierarchy for
   */
  private async _ensureHierarchyLoaded(nodeKey: string): Promise<void> {
    if (this._loadedHierarchyKeys.has(nodeKey)) return;
    if (!this._rootHierarchyPage) return;

    // Check if we have a hierarchy page for this key's region
    // For now, we load all pages from root
    if (this._hierarchyPages.size === 0) {
      await this._loadHierarchyRecursive(this._rootHierarchyPage);
    }
  }

  /**
   * Recursively loads hierarchy pages.
   *
   * @param page - Hierarchy page to load
   */
  private async _loadHierarchyRecursive(page: Hierarchy.Page): Promise<void> {
    const subtree = await Hierarchy.load(this._source!, page);

    // Store all nodes from this page
    for (const [key, node] of Object.entries(subtree.nodes)) {
      if (node) {
        this._loadedHierarchyKeys.add(key);
        // Create cached node entry if not exists
        if (!this._nodeCache.has(key)) {
          const keyArray = this._parseNodeKey(key);
          const { bounds, boundsWgs84 } = this._calculateNodeBounds(keyArray);
          this._nodeCache.set(key, {
            key,
            keyArray,
            state: 'pending',
            pointCount: node.pointCount,
            pointDataOffset: node.pointDataOffset,
            pointDataLength: node.pointDataLength,
            bounds,
            boundsWgs84,
          });
        }
      }
    }

    // Recursively load sub-pages
    for (const [, subPage] of Object.entries(subtree.pages)) {
      if (subPage) {
        await this._loadHierarchyRecursive(subPage);
      }
    }
  }

  /**
   * Finds nodes that intersect the viewport and should be loaded.
   * Implements center-first priority and LOD selection.
   * Loads nodes at ALL depths up to targetDepth to ensure full coverage
   * (parent nodes fill gaps where child nodes don't exist in sparse octrees).
   *
   * @param viewport - Current viewport information
   * @returns Sorted array of nodes to load (by priority)
   */
  async selectNodesForViewport(viewport: ViewportInfo): Promise<CachedNode[]> {
    if (!this._isInitialized) {
      throw new Error('CopcStreamingLoader not initialized. Call initialize() first.');
    }

    // Ensure hierarchy is loaded
    await this._ensureHierarchyLoaded('0-0-0-0');

    const nodesToLoad: CachedNode[] = [];

    // Load ALL nodes that intersect viewport, from depth 0 up to targetDepth + 1
    // This ensures parent nodes provide coverage where child nodes don't exist
    for (const [, node] of this._nodeCache) {
      if (!this._viewportWantsNode(node, viewport)) continue;

      // Add to load list if not already loaded/loading
      if (node.state !== 'loaded' && node.state !== 'loading') {
        // Coarse-to-fine, then nearest-first within a depth
        node.priority = this._nodeLoadPriority(node, viewport);
        nodesToLoad.push(node);
      }
    }

    // Sort by priority (coarse-to-fine, then center-first)
    nodesToLoad.sort(compareNodePriority);

    return nodesToLoad;
  }

  /** Whether a node intersects the viewport and is no deeper than the viewport needs. */
  private _viewportWantsNode(node: CachedNode, viewport: ViewportInfo): boolean {
    return node.keyArray[0] <= viewport.targetDepth + 1 &&
      this._boundsIntersectsViewport(node.boundsWgs84, viewport);
  }

  /** Coarse-to-fine, then nearest the viewport center first within a depth. */
  private _nodeLoadPriority(node: CachedNode, viewport: ViewportInfo): number {
    return nodeLoadPriority(node.keyArray[0], this._calculateNodePriority(node.boundsWgs84, viewport));
  }

  /**
   * Loaded nodes worth keeping: pinned ones, then those in view that still fit the rest of
   * the point budget when every node the viewport wants is taken in load order. Deeper
   * nodes give way to coarser ones.
   */
  private _loadedKeysToKeep(viewport: ViewportInfo): Set<string> {
    const candidates: BudgetCandidate[] = [];
    for (const node of this._nodeCache.values()) {
      const loaded = node.state === 'loaded' && node.bufferStartIndex !== undefined;
      if (this._pinnedKeys.has(node.key)) {
        continue;
      }
      const wanted = loaded
        ? this._boundsIntersectsViewport(node.boundsWgs84, viewport)
        : node.state === 'pending' && this._viewportWantsNode(node, viewport);
      if (wanted) {
        candidates.push({
          key: node.key,
          pointCount: node.pointCount,
          priority: this._nodeLoadPriority(node, viewport),
          loaded,
        });
      }
    }
    const keep = loadedKeysWithinBudget(candidates, this._options.pointBudget - this._pinnedLoadedPoints());
    for (const key of this._pinnedKeys) {
      keep.add(key);
    }
    return keep;
  }

  /** Points of the loaded nodes {@link loadRegion} pinned. */
  private _pinnedLoadedPoints(): number {
    let points = 0;
    for (const key of this._pinnedKeys) {
      const node = this._nodeCache.get(key);
      if (node?.state === 'loaded' && node.bufferStartIndex !== undefined) {
        points += node.pointCount;
      }
    }
    return points;
  }

  /**
   * Queues a node for loading.
   *
   * @param node - Node to queue
   */
  queueNode(node: CachedNode): void {
    if (node.state !== 'pending') return;

    // Check if already in queue
    if (this._loadingQueue.find((n) => n.key === node.key)) return;

    this._loadingQueue.push(node);

    // Sort queue by priority
    this._loadingQueue.sort(compareNodePriority);
  }

  /**
   * Pauses or resumes node dispatch. While paused no queued node is
   * requested, so the loaded points stay put; requests already in flight
   * still complete. Resuming does not drain the queue by itself; call
   * {@link loadQueuedNodes}.
   *
   * @param paused - Whether to pause
   */
  setPaused(paused: boolean): void {
    this._paused = paused;
  }

  /** Whether node dispatch is paused by {@link setPaused}. */
  isPaused(): boolean {
    return this._paused;
  }

  /**
   * Loads nodes from the queue, respecting point budget and concurrency limits.
   */
  async loadQueuedNodes(): Promise<void> {
    // A region load has sized its request against the free buffer space;
    // viewport nodes wait until it finishes.
    if (this._destroyed || this._paused || this._regionLoading) return;
    // Eviction plans with this budget too, so a node too big for it can't block the queue.
    const unpinnedBudget = this._options.pointBudget - this._pinnedLoadedPoints();
    while (
      this._loadingQueue.length > 0 &&
      this._activeRequests < this._options.maxConcurrentRequests &&
      this._totalLoadedPoints + this._unreservedPoints < this._options.pointBudget
    ) {
      // Left queued if it doesn't fit, so it loads once the budget allows.
      const node = this._loadingQueue[0];

      // A node larger than what pinned nodes leave of the budget can't load while they're pinned.
      if (node.pointCount > unpinnedBudget) {
        this._loadingQueue.shift();
        continue;
      }

      // Check if loading this node would exceed budget
      if (this._totalLoadedPoints + this._unreservedPoints + node.pointCount > this._options.pointBudget) {
        this._emit('budgetreached', this._getProgressEvent());
        break;
      }
      this._loadingQueue.shift();

      // Start loading node (don't await, let multiple load in parallel)
      this._loadNode(node);
    }
  }

  /**
   * Removes queued nodes that are outside the current viewport and re-sorts priorities.
   *
   * @param viewport - Current viewport information
   */
  pruneQueueForViewport(viewport: ViewportInfo): void {
    if (this._loadingQueue.length === 0) return;

    this._loadingQueue = this._loadingQueue.filter((node) =>
      this._boundsIntersectsViewport(node.boundsWgs84, viewport)
    );

    for (const node of this._loadingQueue) {
      node.priority = this._nodeLoadPriority(node, viewport);
    }

    this._loadingQueue.sort(compareNodePriority);
  }

  /**
   * Evicts loaded nodes outside the current viewport, and those that no longer fit the
   * point budget, and compacts point buffers. Pinned nodes are always kept.
   * Hierarchy metadata is kept so evicted nodes can be loaded again later.
   *
   * @param viewport - Current viewport information
   * @returns True if eviction completed, or false if active requests are still writing buffers
   */
  evictLoadedNodesOutsideViewport(viewport: ViewportInfo): boolean {
    // Evicting compacts the buffers, which a paused caller relies on not happening.
    if (this._paused) return false;
    if (this._activeRequests > 0 || this._regionLoading) return false;

    return this._compactKeeping(this._loadedKeysToKeep(viewport));
  }

  /**
   * Keeps the given loaded nodes, compacting them to the start of the
   * buffers, and returns every other loaded node to `pending`.
   *
   * @param keepNodeKeys - Keys of the loaded nodes to keep
   * @returns True (compaction always completes once no request is active)
   */
  private _compactKeeping(keepNodeKeys: Set<string>): boolean {
    const keepNodes = Array.from(this._nodeCache.values())
      .filter(
        (node) =>
          node.state === 'loaded' &&
          node.bufferStartIndex !== undefined &&
          keepNodeKeys.has(node.key)
      )
      .sort((a, b) => a.bufferStartIndex! - b.bufferStartIndex!);

    let nextStart = 0;
    for (const node of keepNodes) {
      const oldStart = node.bufferStartIndex!;
      if (oldStart !== nextStart) {
        this._copyNodeBufferRange(oldStart, nextStart, node.pointCount);
      }
      node.bufferStartIndex = nextStart;
      nextStart += node.pointCount;
    }

    let evictedCount = 0;
    for (const node of this._nodeCache.values()) {
      if (node.state === 'loaded' && keepNodeKeys.has(node.key)) continue;
      if (node.state !== 'loaded' && node.state !== 'error') continue;

      node.state = 'pending';
      node.bufferStartIndex = undefined;
      node.error = undefined;
      node.priority = undefined;
      evictedCount++;
    }

    const pointsChanged = nextStart !== this._totalLoadedPoints;
    if (evictedCount > 0 || pointsChanged) {
      this._totalLoadedPoints = nextStart;
      this._totalLoadedNodes = keepNodes.length;
      this._emit('progress', this._getProgressEvent());
      this._scheduleLayerUpdate();
    }
    this._fitCapacity();

    return true;
  }

  /**
   * Resets loaded node data while retaining the COPC hierarchy cache.
   *
   * @returns True if reset completed, or false if active requests are still writing buffers
   */
  resetLoadedData(): boolean {
    if (this._activeRequests > 0 || this._regionLoading) return false;
    this._pinnedKeys.clear();

    this._loadingQueue = [];
    this._totalLoadedPoints = 0;
    this._markChanged(0);
    this._totalLoadedNodes = 0;

    for (const node of this._nodeCache.values()) {
      if (node.state === 'loaded' || node.state === 'loading' || node.state === 'error') {
        node.state = 'pending';
        node.bufferStartIndex = undefined;
        node.error = undefined;
        node.priority = undefined;
      }
    }

    this._emit('progress', this._getProgressEvent());
    this._scheduleLayerUpdate();
    return true;
  }

  /** Whether a region loaded by {@link loadRegion} is pinned. */
  hasPinnedRegion(): boolean {
    return this._pinnedKeys.size > 0;
  }

  /**
   * Unpins the region loaded by {@link loadRegion}; its nodes become ordinary
   * streamed nodes again (evicted when they leave the view).
   */
  clearPinnedRegion(): void {
    this._pinnedKeys.clear();
  }

  /**
   * Loads every node that intersects a region, at every octree depth, and
   * pins them so viewport streaming never evicts them: the region is held at
   * full resolution (e.g. for annotation), whatever the zoom. Loads even while
   * paused, since it only appends to the buffers.
   *
   * When the region does not fit in the free buffer space, nodes outside it
   * are evicted first, unless streaming is paused (eviction would move the
   * loaded points), in which case it throws.
   *
   * @param bounds - `[west, south, east, north]` in WGS84 degrees
   * @param options - `maxPoints` caps the region's size (default: the point budget)
   * @returns The region's node and point counts
   * @throws Error when the region holds more points than allowed or fits, or
   *   another region is still loading
   */
  async loadRegion(
    bounds: [number, number, number, number],
    options: { maxPoints?: number } = {}
  ): Promise<{ nodes: number; points: number }> {
    if (!this._isInitialized) {
      throw new Error('CopcStreamingLoader not initialized. Call initialize() first.');
    }
    if (this._regionLoading) throw new Error('A region is already loading.');
    // Claimed before the first await, so concurrent calls cannot both pass.
    this._regionLoading = true;
    let result: { nodes: number; points: number };
    try {
      await this._ensureHierarchyLoaded('0-0-0-0');
      const [west, south, east, north] = bounds;
      const region = Array.from(this._nodeCache.values()).filter(
        (node) =>
          node.pointCount > 0 &&
          !(
            node.boundsWgs84.maxX < west ||
            node.boundsWgs84.minX > east ||
            node.boundsWgs84.maxY < south ||
            node.boundsWgs84.minY > north
          )
      );
      const total = region.reduce((sum, node) => sum + node.pointCount, 0);
      const limit = Math.min(options.maxPoints ?? Infinity, this._options.pointBudget);
      if (total > limit) {
        throw new Error(
          `The region holds ${total} points, more than the ${limit} allowed; choose a smaller area.`
        );
      }
      const regionKeys = new Set(region.map((node) => node.key));
      // Let requests already writing the buffers finish before sizing ours.
      while (this._activeRequests > 0) await new Promise((r) => setTimeout(r, 50));
      const pending = region.filter((node) => node.state !== 'loaded');
      const needed = pending.reduce((sum, node) => sum + node.pointCount, 0);
      if (this._totalLoadedPoints + needed > this._options.pointBudget) {
        if (this._paused) {
          throw new Error(
            `The region needs ${needed} more points but only ${
              this._options.pointBudget - this._totalLoadedPoints
            } fit while streaming is paused.`
          );
        }
        // Evict everything outside the region (previous pins included).
        this._compactKeeping(regionKeys);
      }
      this._pinnedKeys = regionKeys;
      this._loadingQueue = this._loadingQueue.filter((node) => !regionKeys.has(node.key));
      for (const node of pending) {
        if (node.state === 'error') node.state = 'pending';
      }
      let next = 0;
      const worker = async () => {
        // Stop taking nodes once destroy() has run.
        while (!this._destroyed && next < pending.length) {
          const node = pending[next++];
          if (node.state === 'pending') await this._loadNode(node);
        }
      };
      await Promise.all(
        Array.from({ length: Math.max(1, this._options.maxConcurrentRequests) }, worker)
      );
      // destroy() during the load leaves nodes unloaded: do not report the
      // region as loaded.
      if (this._destroyed) throw createAbortError('Region load aborted: loader was destroyed');
      // A node that failed leaves the region incomplete: report it rather
      // than a full-resolution result with missing points.
      const failed = pending.filter((node) => node.state === 'error');
      if (failed.length > 0) {
        this._pinnedKeys.clear();
        throw new Error(`Failed to load ${failed.length} of the region's ${region.length} nodes.`);
      }
      result = { nodes: region.length, points: total };
    } finally {
      this._regionLoading = false;
      if (!this._destroyed) void this.loadQueuedNodes();
    }
    return result;
  }

  /**
   * Copies a node's point data from one buffer range to another.
   *
   * @param fromStart - Source point index
   * @param toStart - Destination point index
   * @param pointCount - Number of points to copy
   */
  private _copyNodeBufferRange(fromStart: number, toStart: number, pointCount: number): void {
    this._markChanged(toStart);
    this._positions!.copyWithin(toStart * 3, fromStart * 3, (fromStart + pointCount) * 3);
    this._intensities!.copyWithin(toStart, fromStart, fromStart + pointCount);
    this._classifications!.copyWithin(toStart, fromStart, fromStart + pointCount);

    if (this._colors) {
      this._colors.copyWithin(toStart * 4, fromStart * 4, (fromStart + pointCount) * 4);
    }

    for (const arr of Object.values(this._extraAttributes)) {
      arr.copyWithin(toStart, fromStart, fromStart + pointCount);
    }
  }

  /**
   * Loads a single node's point data.
   *
   * @param node - Node to load
   */
  private async _loadNode(node: CachedNode): Promise<void> {
    if (node.state === 'loaded' || node.state === 'loading') return;

    node.state = 'loading';
    this._activeRequests++;
    this._unreservedPoints += node.pointCount;
    let startIndex: number | undefined;

    try {
      const hierarchyNode: Hierarchy.Node = {
        pointCount: node.pointCount,
        pointDataOffset: node.pointDataOffset,
        pointDataLength: node.pointDataLength,
      };

      const compressed = await Copc.loadCompressedPointDataBuffer(this._source!, hierarchyNode);
      // Don't decode for a destroyed loader
      if (this._destroyed) return;
      const { header, eb } = this._copc!;
      const decoded = await decodeLaz({
        coordinateOrigin: this._coordinateOrigin,
        projection: this._needsTransform && this._transformer ? this._projection : null,
        verticalUnitFactor: this._verticalUnitFactor,
        includeColors: this._colors !== null,
        source: { kind: 'chunk', bytes: compressed, pointCount: node.pointCount, header, eb },
        // Until detected, ask for every extra dimension
        extraDimensions: this._dimensionsDetected ? Object.keys(this._extraAttributes) : null,
      }, this._options.useWorkers);
      if (!this._positions) {
        // Destroyed while decoding: the buffers are gone
        return;
      }

      // Reserve and write with no await between, so the reservation is never left unwritten
      // Set startIndex only once capacity is secured, so a failed allocation still releases the reservation
      this._ensureCapacity(this._totalLoadedPoints + node.pointCount);
      startIndex = this._totalLoadedPoints;
      node.bufferStartIndex = startIndex;
      this._unreservedPoints -= node.pointCount;
      this._totalLoadedPoints += node.pointCount;

      // Detect dimensions on first node
      if (!this._dimensionsDetected) {
        for (const dimName of Object.keys(decoded.extraAttributes)) {
          this._availableDimensions.add(dimName);
          const config = DIMENSION_CONFIGS[dimName] || { arrayType: 'float32' };
          this._extraAttributes[dimName] = createAttributeArray(
            config.arrayType,
            this._capacity
          );
        }
        this._dimensionsDetected = true;
      }

      writeDecodedPoints(decoded, startIndex, this._pointBuffers());
      this._markChanged(startIndex);

      node.state = 'loaded';
      this._totalLoadedNodes++;

      this._emit('nodeloaded', node);
      this._emit('progress', this._getProgressEvent());

      // Schedule batched layer update
      this._scheduleLayerUpdate();
    } catch (error) {
      if (this._destroyed) return;
      node.state = 'error';
      node.error = error instanceof Error ? error.message : String(error);
      // Give back the reserved space when it is the last reservation; any
      // other is reclaimed by the next compaction, which drops failed nodes.
      if (startIndex !== undefined && startIndex + node.pointCount === this._totalLoadedPoints) {
        this._totalLoadedPoints = startIndex;
      }
      node.bufferStartIndex = undefined;
      console.warn(`Failed to load node ${node.key}:`, error);
      this._emit('error', error as Error);
    } finally {
      if (startIndex === undefined) {
        this._unreservedPoints -= node.pointCount;
      }
      this._activeRequests--;
      // Continue loading more nodes
      if (!this._destroyed) this.loadQueuedNodes();
    }
  }

  /**
   * The buffers decoded points are copied into.
   */
  private _pointBuffers(): PointBuffers {
    return {
      positions: this._positions!,
      intensities: this._intensities!,
      classifications: this._classifications!,
      colors: this._colors,
      extraAttributes: this._extraAttributes,
    };
  }

  /**
   * Schedules a batched layer update.
   */
  private _scheduleLayerUpdate(): void {
    if (this._pendingLayerUpdate) return;
    this._pendingLayerUpdate = true;

    // Batch updates every 100ms
    this._updateBatchTimeout = setTimeout(() => {
      this._performLayerUpdate();
      this._pendingLayerUpdate = false;
      this._updateBatchTimeout = null;
    }, 100);
  }

  /**
   * Records that points from `start` on were written, for the next layer update.
   */
  private _markChanged(start: number): void {
    this._changedFrom = Math.min(this._changedFrom, start);
  }

  /**
   * Performs the layer update callback.
   */
  private _performLayerUpdate(): void {
    if (this._onPointsLoaded) {
      const data = this.getLoadedPointCloudData();
      data.changedFrom = Math.min(this._changedFrom, data.pointCount);
      this._changedFrom = Infinity;
      this._onPointsLoaded(data);
    }
  }

  /**
   * Sets the callback for when points are loaded.
   *
   * @param callback - Function to call with updated point cloud data
   */
  setOnPointsLoaded(callback: (data: PointCloudData) => void): void {
    this._onPointsLoaded = callback;
  }

  /**
   * The buffer range of every fully loaded node, ascending by start index.
   * Ranges move when eviction compacts the buffers, so read them afresh with
   * each {@link getLoadedPointCloudData} rather than caching them.
   *
   * @returns One range per loaded node
   */
  getLoadedNodeRanges(): PointNodeRange[] {
    const ranges: PointNodeRange[] = [];
    for (const node of this._nodeCache.values()) {
      if (node.state === 'loaded' && node.bufferStartIndex !== undefined) {
        ranges.push({ key: node.key, start: node.bufferStartIndex, count: node.pointCount });
      }
    }
    return ranges.sort((a, b) => a.start - b.start);
  }

  /**
   * Gets the current loaded point cloud data for rendering.
   *
   * @returns Current loaded data
   */
  getLoadedPointCloudData(): PointCloudData {
    const pointCount = this._totalLoadedPoints;

    // Build trimmed extra attributes
    const trimmedExtraAttributes: ExtraPointAttributes = {};
    for (const [name, arr] of Object.entries(this._extraAttributes)) {
      trimmedExtraAttributes[name] = arr.subarray(0, pointCount) as AttributeArray;
    }

    return {
      positions: this._positions!.subarray(0, pointCount * 3),
      coordinateOrigin: this._coordinateOrigin,
      colors: this._colors?.subarray(0, pointCount * 4),
      intensities: this._intensities!.subarray(0, pointCount),
      classifications: this._classifications!.subarray(0, pointCount),
      extraAttributes:
        Object.keys(trimmedExtraAttributes).length > 0
          ? trimmedExtraAttributes
          : undefined,
      pointCount,
      bounds: this._bounds!,
      hasRGB: this._hasColor,
      hasIntensity: true,
      hasClassification: true,
      wkt: this._copc?.wkt,
      nodeRanges: this.getLoadedNodeRanges(),
    };
  }

  /**
   * Gets the current streaming progress.
   *
   * @returns Progress event data
   */
  private _getProgressEvent(): StreamingProgressEvent {
    return {
      totalNodesInView: this._nodeCache.size,
      loadedNodes: this._totalLoadedNodes,
      loadedPoints: this._totalLoadedPoints,
      pointBudget: this._options.pointBudget,
      isLoading: this._activeRequests > 0 || this._loadingQueue.length > 0,
      queueSize: this._loadingQueue.length,
    };
  }

  /**
   * Registers an event handler.
   *
   * @param event - Event type
   * @param handler - Handler function
   */
  on(event: StreamingLoaderEvent, handler: StreamingLoaderEventHandler): void {
    if (!this._eventHandlers.has(event)) {
      this._eventHandlers.set(event, new Set());
    }
    this._eventHandlers.get(event)!.add(handler);
  }

  /**
   * Removes an event handler.
   *
   * @param event - Event type
   * @param handler - Handler function
   */
  off(event: StreamingLoaderEvent, handler: StreamingLoaderEventHandler): void {
    this._eventHandlers.get(event)?.delete(handler);
  }

  /**
   * Emits an event to all registered handlers.
   *
   * @param event - Event type
   * @param data - Event data
   */
  private _emit(
    event: StreamingLoaderEvent,
    data: StreamingProgressEvent | CachedNode | Error
  ): void {
    const handlers = this._eventHandlers.get(event);
    if (handlers) {
      for (const handler of handlers) {
        handler(event, data);
      }
    }
  }

  /**
   * Gets the total number of loaded points.
   */
  getLoadedPointCount(): number {
    return this._totalLoadedPoints;
  }

  /**
   * Changes the point budget. Loading resumes if it grew; points already loaded past a
   * smaller budget stay until the next {@link evictLoadedNodesOutsideViewport}.
   *
   * @returns True if more points are loaded or loading than the new budget allows
   */
  setPointBudget(pointBudget: number): boolean {
    this._options.pointBudget = pointBudget;
    void this.loadQueuedNodes();
    // Loading nodes reserve their points only once decoded, so count them separately.
    return this._totalLoadedPoints + this._unreservedPoints > pointBudget;
  }

  /**
   * Gets the configured point budget.
   *
   * @returns Maximum point count for the streaming buffers
   */
  getPointBudget(): number {
    return this._options.pointBudget;
  }

  /**
   * Estimates viewport coverage ratio by loaded nodes.
   *
   * @param viewport - Current viewport information
   * @param minDepth - Minimum octree depth to consider
   * @returns Coverage ratio from 0 to 1
   */
  getViewportCoverageRatio(viewport: ViewportInfo, minDepth: number = 0): number {
    const [west, south, east, north] = viewport.bounds;
    const viewportArea = (east - west) * (north - south);
    if (viewportArea <= 0) return 0;

    let coveredArea = 0;

    for (const node of this._nodeCache.values()) {
      if (node.state !== 'loaded') continue;
      if (node.keyArray[0] < minDepth) continue;

      const intersectWest = Math.max(west, node.boundsWgs84.minX);
      const intersectEast = Math.min(east, node.boundsWgs84.maxX);
      const intersectSouth = Math.max(south, node.boundsWgs84.minY);
      const intersectNorth = Math.min(north, node.boundsWgs84.maxY);

      if (intersectWest < intersectEast && intersectSouth < intersectNorth) {
        coveredArea += (intersectEast - intersectWest) * (intersectNorth - intersectSouth);
      }
    }

    return Math.min(1.0, coveredArea / viewportArea);
  }

  /**
   * Gets the total number of loaded nodes.
   */
  getLoadedNodeCount(): number {
    return this._totalLoadedNodes;
  }

  /**
   * Checks if the loader is currently loading.
   */
  isLoading(): boolean {
    return this._activeRequests > 0 || this._loadingQueue.length > 0;
  }

  /**
   * Gets the full COPC metadata for the loaded file.
   *
   * @returns COPC metadata or undefined if not initialized
   */
  getCopcMetadata(): import('../core/types').CopcMetadata | undefined {
    if (!this._copc) return undefined;

    const { header, info } = this._copc;

    // Extract dimension info
    const dimensions: import('../core/types').DimensionInfo[] = [];
    if (header.pointDataRecordFormat !== undefined) {
      // Standard LAS dimensions based on point data record format
      const standardDims = ['X', 'Y', 'Z', 'Intensity', 'ReturnNumber', 'NumberOfReturns',
                           'ScanDirectionFlag', 'EdgeOfFlightLine', 'Classification',
                           'ScanAngleRank', 'UserData', 'PointSourceId'];
      for (const dimName of standardDims) {
        dimensions.push({
          name: dimName,
          type: dimName === 'X' || dimName === 'Y' || dimName === 'Z' ? 'float' :
                dimName === 'Intensity' ? 'uint16' : 'uint8',
          size: dimName === 'X' || dimName === 'Y' || dimName === 'Z' ? 8 :
                dimName === 'Intensity' ? 2 : 1,
          scale: dimName === 'X' ? header.scale[0] :
                 dimName === 'Y' ? header.scale[1] :
                 dimName === 'Z' ? header.scale[2] : undefined,
          offset: dimName === 'X' ? header.offset[0] :
                  dimName === 'Y' ? header.offset[1] :
                  dimName === 'Z' ? header.offset[2] : undefined,
        });
      }
      // Add RGB if available
      const colorFormats = [2, 3, 5, 7, 8, 10];
      if (colorFormats.includes(header.pointDataRecordFormat)) {
        dimensions.push({ name: 'Red', type: 'uint16', size: 2 });
        dimensions.push({ name: 'Green', type: 'uint16', size: 2 });
        dimensions.push({ name: 'Blue', type: 'uint16', size: 2 });
      }
    }

    return {
      lasVersion: `${header.majorVersion}.${header.minorVersion}`,
      pointDataRecordFormat: header.pointDataRecordFormat,
      generatingSoftware: header.generatingSoftware || 'Unknown',
      creationDate: header.fileCreationYear ? {
        year: header.fileCreationYear,
        dayOfYear: header.fileCreationDayOfYear || 1,
      } : undefined,
      scale: header.scale as [number, number, number],
      offset: header.offset as [number, number, number],
      nativeBounds: {
        min: header.min as [number, number, number],
        max: header.max as [number, number, number],
      },
      copcInfo: {
        spacing: info.spacing,
        rootHierarchyOffset: info.rootHierarchyPage?.pageOffset || 0,
        pointSpacing: this._calculateNominalSpacing(header),
      },
      dimensions,
    };
  }

  /**
   * Calculates the nominal point spacing from bounding box area.
   * Uses formula: sqrt(area / pointCount) * unitFactor
   *
   * @param header - COPC header with bounds and point count
   * @returns Estimated point spacing in meters
   */
  private _calculateNominalSpacing(header: { min: number[]; max: number[]; pointCount: number }): number {
    const width = header.max[0] - header.min[0];
    const height = header.max[1] - header.min[1];
    const area = width * height;

    if (area <= 0 || header.pointCount <= 0) {
      return 0;
    }

    const spacingInSourceUnits = Math.sqrt(area / header.pointCount);
    return spacingInSourceUnits * this._verticalUnitFactor;
  }

  /**
   * Gets the WKT coordinate reference system string.
   *
   * @returns WKT string or undefined if not available
   */
  getWkt(): string | undefined {
    return this._copc?.wkt;
  }

  /**
   * Destroys the streaming loader and cleans up resources.
   */
  destroy(): void {
    // A fetch still in flight must not touch the buffers or update a layer
    // after teardown.
    this._destroyed = true;
    this._abort.abort();
    this._onPointsLoaded = undefined;

    // Clear timeout
    if (this._updateBatchTimeout) {
      clearTimeout(this._updateBatchTimeout);
    }

    // Clear all state
    this._loadingQueue = [];
    this._nodeCache.clear();
    this._hierarchyPages.clear();
    this._loadedHierarchyKeys.clear();
    this._eventHandlers.clear();

    // Release buffers
    this._positions = null;
    this._colors = null;
    this._intensities = null;
    this._classifications = null;
    this._extraAttributes = {};
  }
}

/**
 * Error for work cancelled by destroy().
 */
function createAbortError(message: string): Error {
  const error = new Error(message);
  error.name = 'AbortError';
  return error;
}
