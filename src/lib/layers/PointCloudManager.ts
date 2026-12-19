import { PointCloudLayer } from '@deck.gl/layers';
import type { PickingInfo } from '@deck.gl/core';
import { COORDINATE_SYSTEM } from '@deck.gl/core';
import type { DeckOverlay } from '../core/DeckOverlay';
import type { PointCloudData } from '../loaders/types';
import type { ColormapName, ColorRangeConfig, ColorScheme, PointCloudBounds } from '../core/types';
import type { PickedPointInfo, PointCloudLayerOptions, PointCloudStyleOverride } from './types';
import { type ColorResult, type ColorReuse, ColorSchemeProcessor, getSchemeFilterValues } from '../colorizers/ColorScheme';
import { resizedArray } from '../loaders/pointBuffers';

// Web Mercator ground resolution at zoom 0 (meters/pixel at the equator) for a 512px tile.
const WEB_MERCATOR_METERS_PER_PIXEL_AT_ZOOM_0 = 78271.51696402048;

/**
 * Converts a pixel size at `referenceZoom` into meters.
 */
function pointSizeMeters(
  sizePixels: number,
  referenceZoom: number,
  latitudeDeg: number,
  minMeters: number,
): number {
  const metersPerPixel =
    (WEB_MERCATOR_METERS_PER_PIXEL_AT_ZOOM_0 * Math.cos((latitudeDeg * Math.PI) / 180)) /
    2 ** referenceZoom;
  return Math.max(sizePixels * metersPerPixel, minMeters);
}

/**
 * Chunk size - 1 million points per layer to stay within WebGL limits
 */
const CHUNK_SIZE = 1000000;

/**
 * `colors` when it holds `length` to twice `length` bytes, otherwise a resized array with its
 * first `keep` bytes. Grows by half again, so the colors of a streamed cloud aren't reallocated
 * every update, and shrinks to `length` once oversized, so they follow a shrunk positions buffer.
 */
function colorsWithCapacity(colors: Uint8Array, length: number, keep: number): Uint8Array {
  if (colors.length >= length && colors.length <= length * 2) {
    return colors;
  }
  const size = colors.length < length ? Math.max(length, Math.floor(colors.length * 1.5)) : length;
  return resizedArray(colors, size, keep);
}

/**
 * Data of a deck.gl chunk layer. A layer rebuilt with the same object doesn't upload it again.
 */
interface ChunkLayerData {
  length: number;
  attributes: {
    getPosition: { value: Float32Array; size: 3 };
    getColor: { value: Uint8Array; size: 4 };
  };
}

/**
 * Layer data for a chunk's positions and colors.
 */
function createChunkLayerData(positions: Float32Array, colors: Uint8Array): ChunkLayerData {
  return {
    length: positions.length / 3,
    attributes: {
      getPosition: { value: positions, size: 3 },
      getColor: { value: colors, size: 4 },
    },
  };
}

/**
 * Internal point cloud data with computed colors
 */
interface ManagedPointCloud {
  id: string;
  data: PointCloudData;
  /** Per-point RGBA colors. May be longer than the data, to leave room for streamed points. */
  colors: Uint8Array;
  /** Bounds `colors` were computed with, if the color scheme has them */
  colorBounds?: { min: number; max: number };
  coordinateOrigin: [number, number, number]; // [lng, lat, 0] center point
  /** Per-layer visibility (default: true) */
  visible: boolean;
  /** Per-layer opacity override (null means use global) */
  opacityOverride: number | null;
  /** Data of the deck.gl chunk layers currently created for this point cloud */
  chunkData: ChunkLayerData[];
  /** Part of the chunk layer ids, changed whenever the point buffers are reallocated */
  layerGeneration?: number;
  /** Full range of the gradient-colored values, if the current scheme yielded one */
  dataBounds?: { min: number; max: number };
  /** Per-cloud style overrides (null means use the manager-wide options) */
  styleOverride: PointCloudStyleOverride | null;
}

/** The style fields whose change requires recomputing a cloud's colors. */
const COLOR_OVERRIDE_KEYS = ['colorScheme', 'colormap', 'colorRange'] as const;

/**
 * Manages deck.gl PointCloudLayer instances for visualization.
 */
export class PointCloudManager {
  private _deckOverlay: DeckOverlay;
  private _pointClouds: Map<string, ManagedPointCloud>;
  private _options: PointCloudLayerOptions;
  private _colorProcessor: ColorSchemeProcessor;
  private _lastComputedBounds?: { min: number; max: number };
  /** Color bounds of each cloud that follows the manager-wide color settings */
  private _globalColorBounds = new Map<string, { min: number; max: number }>();

  constructor(deckOverlay: DeckOverlay, options: Partial<PointCloudLayerOptions> = {}) {
    this._deckOverlay = deckOverlay;
    this._pointClouds = new Map();
    this._colorProcessor = new ColorSchemeProcessor();
    this._options = {
      pointSize: options.pointSize ?? 2,
      pointSizeReferenceZoom: options.pointSizeReferenceZoom,
      minPointSizeMeters: options.minPointSizeMeters ?? 0,
      opacity: options.opacity ?? 1.0,
      colorScheme: options.colorScheme ?? 'elevation',
      usePercentile: options.usePercentile ?? true,
      colormap: options.colormap ?? 'viridis',
      colorRange: options.colorRange,
      elevationRange: options.elevationRange ?? null,
      filterRange: options.filterRange ?? null,
      pickable: options.pickable ?? false,
      zOffset: options.zOffset ?? 0,
      classificationStyles: options.classificationStyles,
      onHover: options.onHover,
      onClick: options.onClick,
    };
  }

  /**
   * Sets the hover callback.
   *
   * @param callback - Function called when a point is hovered
   */
  setOnHover(callback: ((info: PickedPointInfo | null) => void) | undefined): void {
    this._options.onHover = callback;
  }

  /**
   * Computes a point cloud's colors with its effective style (its overrides on
   * top of the manager-wide options). Only clouds that follow the manager-wide
   * color settings update the bounds reported for the colorbar.
   */
  private _computeColors(
    id: string,
    data: PointCloudData,
    override: PointCloudStyleOverride | null,
    reuse?: ColorReuse,
  ): ColorResult {
    const result = this._colorProcessor.getColorsWithBounds(
      data,
      override?.colorScheme ?? this._options.colorScheme,
      {
        usePercentile: this._options.usePercentile,
        colormap: override?.colormap ?? this._options.colormap,
        colorRange: override?.colorRange ?? this._options.colorRange,
        hiddenClassifications: this._options.hiddenClassifications,
        classificationStyles: this._options.classificationStyles,
      },
      reuse,
    );
    const followsGlobalColors = !override || COLOR_OVERRIDE_KEYS.every((key) => override[key] === undefined);
    if (result.bounds && followsGlobalColors) {
      this._lastComputedBounds = result.bounds;
      this._globalColorBounds.set(id, result.bounds);
    } else {
      this._globalColorBounds.delete(id);
    }
    return result;
  }

  /**
   * Points the colorbar bounds at the most recent cloud that still follows the
   * manager-wide colors, or clears them when none does. Called when a cloud
   * stops supplying bounds (removed, or given a color override).
   */
  private _reselectBounds(): void {
    this._lastComputedBounds = [...this._globalColorBounds.values()].pop();
  }

  /**
   * Adds a point cloud to the visualization.
   *
   * @param id - Unique identifier for the point cloud
   * @param data - Point cloud data (positions are already offsets from coordinateOrigin)
   * @param style - Optional style overrides for this point cloud only
   */
  addPointCloud(id: string, data: PointCloudData, style?: PointCloudStyleOverride): void {
    const styleOverride = normalizeStyleOverride(style);
    const result = this._computeColors(id, data, styleOverride);

    // Use the coordinate origin from the data - positions are already stored as offsets
    const coordinateOrigin = data.coordinateOrigin;

    this._pointClouds.set(id, {
      id,
      data,
      colors: result.colors,
      colorBounds: result.bounds,
      coordinateOrigin,
      visible: true,
      opacityOverride: null,
      chunkData: [],
      dataBounds: result.dataBounds,
      styleOverride,
    });
    this._createLayer(id);
  }

  /**
   * Updates an existing point cloud with new data.
   * Used for streaming/incremental loading where points are added over time.
   *
   * @param id - Unique identifier for the point cloud
   * @param data - Updated point cloud data
   */
  updatePointCloud(id: string, data: PointCloudData): void {
    const existing = this._pointClouds.get(id);

    if (!data.positions || data.pointCount === 0) {
      if (existing) {
        this._pointClouds.set(id, {
          id,
          data,
          colors: new Uint8Array(0),
          coordinateOrigin: data.coordinateOrigin,
          visible: existing.visible,
          opacityOverride: existing.opacityOverride,
          chunkData: existing.chunkData,
          layerGeneration: existing.layerGeneration,
          styleOverride: existing.styleOverride,
        });
        this._createLayer(id);
      }
      return;
    }

    if (existing) {
      // Points before `changedFrom` are as they were last update, so they keep their colors
      // and, where a whole chunk of them is unchanged, their layer
      const changedFrom = Math.min(data.changedFrom ?? 0, existing.data.pointCount);
      // Colors follow the capacity of the positions buffer, so they only resize when it does
      const capacity = Math.max(data.pointCount, data.positions.buffer.byteLength / 12);
      const result = this._computeColors(id, data, existing.styleOverride, {
        colors: colorsWithCapacity(existing.colors, capacity * 4, changedFrom * 4),
        start: changedFrom,
        bounds: existing.colorBounds,
      });

      this._pointClouds.set(id, {
        id,
        data,
        colors: result.colors,
        colorBounds: result.bounds,
        coordinateOrigin: data.coordinateOrigin,
        visible: existing.visible,
        opacityOverride: existing.opacityOverride,
        chunkData: existing.chunkData,
        layerGeneration: existing.layerGeneration,
        dataBounds: result.dataBounds,
        styleOverride: existing.styleOverride,
      });

      // Recolored points need their layers rebuilt too, and every layer does once the
      // loader or the colors reallocate their buffers, so none keeps the old ones alive
      const sameBuffers = data.positions.buffer === existing.data.positions?.buffer &&
        result.colors.buffer === existing.colors.buffer;
      this._createLayer(id, sameBuffers ? result.start : 0);
    } else {
      // New point cloud - use existing addPointCloud
      this.addPointCloud(id, data);
    }
  }

  /**
   * Gets the current point count for a point cloud.
   *
   * @param id - Point cloud ID
   * @returns Point count or 0 if not found
   */
  getPointCount(id: string): number {
    return this._pointClouds.get(id)?.data.pointCount || 0;
  }

  /**
   * Removes a point cloud from the visualization.
   *
   * @param id - ID of the point cloud to remove
   */
  removePointCloud(id: string): void {
    const pc = this._pointClouds.get(id);
    if (pc) {
      this._removeChunkLayers(id, 0, pc.chunkData.length);
    }
    this._pointClouds.delete(id);
    if (this._globalColorBounds.delete(id)) this._reselectBounds();
  }

  /**
   * Checks if a point cloud exists.
   *
   * @param id - Point cloud ID
   * @returns True if exists
   */
  hasPointCloud(id: string): boolean {
    return this._pointClouds.has(id);
  }

  /**
   * Gets all point cloud IDs.
   *
   * @returns Array of point cloud IDs
   */
  getPointCloudIds(): string[] {
    return Array.from(this._pointClouds.keys());
  }

  /**
   * Gets the bounds of a point cloud.
   *
   * @param id - Point cloud ID
   * @returns Bounds or undefined if not found
   */
  getPointCloudBounds(id: string): PointCloudBounds | undefined {
    return this._pointClouds.get(id)?.data.bounds;
  }

  /**
   * Updates styling options for all point clouds.
   *
   * @param options - New style options
   */
  updateStyle(options: Partial<PointCloudLayerOptions>): void {
    const colorSchemeChanged = options.colorScheme !== undefined &&
      options.colorScheme !== this._options.colorScheme;
    const percentileChanged = options.usePercentile !== undefined &&
      options.usePercentile !== this._options.usePercentile;
    const colormapChanged = options.colormap !== undefined &&
      options.colormap !== this._options.colormap;
    const colorRangeChanged = options.colorRange !== undefined;
    const hiddenClassificationsChanged = options.hiddenClassifications !== undefined;
    const classificationStylesChanged = options.classificationStyles !== undefined;
    const filterChanged = options.elevationRange !== undefined || options.filterRange !== undefined;

    this._options = { ...this._options, ...options };

    // If color-related settings changed, recompute colors
    const recolor =
      colorSchemeChanged ||
      percentileChanged ||
      colormapChanged ||
      colorRangeChanged ||
      hiddenClassificationsChanged ||
      classificationStylesChanged;
    if (recolor) {
      // Drop bounds from the previous settings, which may yield none (e.g. no
      // point cloud has the color-by attribute)
      this._lastComputedBounds = undefined;
      for (const [id, pc] of this._pointClouds) {
        const result = this._computeColors(id, pc.data, pc.styleOverride);
        this._pointClouds.set(id, {
          ...pc,
          colors: result.colors,
          colorBounds: result.bounds,
          dataBounds: result.dataBounds,
        });
      }
    }

    // Recreate all layers with new options. Other options change only layer props, so
    // layers keep their data.
    this._updateAllLayers(recolor || filterChanged ? 0 : Infinity);
  }

  /**
   * Sets the point size.
   *
   * @param size - Point size in pixels (at `pointSizeReferenceZoom` when set)
   */
  setPointSize(size: number): void {
    this.updateStyle({ pointSize: size });
  }

  /**
   * Sets the global opacity for all point clouds.
   * This also clears any per-layer opacity overrides so the global value takes effect.
   *
   * @param opacity - Opacity value (0-1)
   */
  setOpacity(opacity: number): void {
    // Clear all per-layer opacity overrides so global opacity takes effect
    for (const [id, pc] of this._pointClouds) {
      if (pc.opacityOverride !== null) {
        this._pointClouds.set(id, { ...pc, opacityOverride: null });
      }
    }
    this.updateStyle({ opacity });
  }

  /**
   * Sets the color scheme.
   *
   * @param scheme - Color scheme to apply
   */
  setColorScheme(scheme: ColorScheme): void {
    this.updateStyle({ colorScheme: scheme });
  }

  /**
   * Sets whether to use percentile range for elevation/intensity coloring.
   *
   * @param usePercentile - Whether to use percentile range (2-98%)
   */
  setUsePercentile(usePercentile: boolean): void {
    this.updateStyle({ usePercentile });
  }

  /**
   * Sets the colormap for elevation/intensity coloring.
   *
   * @param colormap - Colormap name
   */
  setColormap(colormap: ColormapName): void {
    this.updateStyle({ colormap });
  }

  /**
   * Sets the color range configuration.
   *
   * @param colorRange - Color range configuration
   */
  setColorRange(colorRange: ColorRangeConfig): void {
    this.updateStyle({ colorRange });
  }

  /**
   * Sets the elevation range filter.
   *
   * @param range - [min, max] elevation or null to disable
   */
  setElevationRange(range: [number, number] | null): void {
    this.updateStyle({ elevationRange: range });
  }

  /**
   * Sets the range filter, excluding points whose value for the current
   * color scheme falls outside [min, max].
   *
   * @param range - [min, max] or null to disable
   */
  setFilterRange(range: [number, number] | null): void {
    this.updateStyle({ filterRange: range });
  }

  /**
   * Sets whether points are pickable (enables hover/click interactions).
   *
   * @param pickable - Whether points should be pickable
   */
  setPickable(pickable: boolean): void {
    this.updateStyle({ pickable });
  }

  /**
   * Sets the Z offset for vertical adjustment.
   *
   * @param offset - Z offset in meters
   */
  setZOffset(offset: number): void {
    this.updateStyle({ zOffset: offset });
  }

  /**
   * Sets the hidden classifications for filtering.
   *
   * @param hidden - Set of classification codes to hide
   */
  setHiddenClassifications(hidden: Set<number>): void {
    this.updateStyle({ hiddenClassifications: hidden });
  }

  /**
   * Sets visibility for a specific point cloud.
   *
   * @param id - Point cloud ID
   * @param visible - Whether the point cloud should be visible
   */
  setPointCloudVisibility(id: string, visible: boolean): void {
    const pc = this._pointClouds.get(id);
    if (pc) {
      this._pointClouds.set(id, { ...pc, visible });
      this._createLayer(id);
    }
  }

  /**
   * Gets visibility for a specific point cloud.
   *
   * @param id - Point cloud ID
   * @returns Whether the point cloud is visible, or undefined if not found
   */
  getPointCloudVisibility(id: string): boolean | undefined {
    return this._pointClouds.get(id)?.visible;
  }

  /**
   * Sets opacity for a specific point cloud.
   *
   * @param id - Point cloud ID
   * @param opacity - Opacity value (0-1), or null to use global opacity
   */
  setPointCloudOpacity(id: string, opacity: number | null): void {
    const pc = this._pointClouds.get(id);
    if (pc) {
      this._pointClouds.set(id, { ...pc, opacityOverride: opacity });
      this._createLayer(id, Infinity);
    }
  }

  /**
   * Gets opacity for a specific point cloud.
   *
   * @param id - Point cloud ID
   * @returns Opacity value (0-1), or undefined if not found
   */
  getPointCloudOpacity(id: string): number | undefined {
    const pc = this._pointClouds.get(id);
    if (!pc) return undefined;
    return pc.opacityOverride ?? this._options.opacity;
  }

  /**
   * Sets style overrides for one point cloud, replacing any it had. Fields left
   * unset follow the manager-wide options, so `setPointCloudStyle(id, null)`
   * (or `{}`) makes the cloud follow them entirely again. Colors are only
   * recomputed when a color setting changed.
   *
   * @param id - Point cloud ID
   * @param style - The overrides, or null to clear them
   */
  setPointCloudStyle(id: string, style: PointCloudStyleOverride | null): void {
    const pc = this._pointClouds.get(id);
    if (!pc) return;
    const styleOverride = normalizeStyleOverride(style);
    if (sameColorOverrides(pc.styleOverride, styleOverride)) {
      // Point size and Z offset are layer props, so the layers keep their data
      this._pointClouds.set(id, { ...pc, styleOverride });
      this._createLayer(id, Infinity);
      return;
    }
    const result = this._computeColors(id, pc.data, styleOverride);
    this._pointClouds.set(id, {
      ...pc,
      styleOverride,
      colors: result.colors,
      colorBounds: result.bounds,
      dataBounds: result.dataBounds,
    });
    if (!this._globalColorBounds.has(id)) this._reselectBounds();
    this._createLayer(id);
  }

  /**
   * Gets the style overrides of one point cloud.
   *
   * @param id - Point cloud ID
   * @returns A copy of the overrides (empty when the cloud follows the
   *   manager-wide options), or undefined if not found
   */
  getPointCloudStyle(id: string): PointCloudStyleOverride | undefined {
    const pc = this._pointClouds.get(id);
    if (!pc) return undefined;
    return cloneStyleOverride(pc.styleOverride) ?? {};
  }

  /**
   * Clears all point clouds.
   */
  clear(): void {
    for (const [id, pc] of this._pointClouds) {
      this._removeChunkLayers(id, 0, pc.chunkData.length);
    }
    this._pointClouds.clear();
    this._globalColorBounds.clear();
    this._lastComputedBounds = undefined;
  }

  /**
   * Gets the current options.
   */
  getOptions(): PointCloudLayerOptions {
    return { ...this._options };
  }

  /**
   * Gets the live data of a loaded point cloud. The arrays are the ones the
   * layers render from (for a streamed cloud, views of the loader's buffers),
   * so in-place edits such as reclassification show after {@link refreshColors}.
   *
   * @param id - Point cloud id
   * @returns The data, or null when no such cloud is loaded
   */
  getPointCloudData(id: string): PointCloudData | null {
    return this._pointClouds.get(id)?.data ?? null;
  }

  /**
   * Gets the live data of every cloud drawn, including clouds managed as part of another,
   * each with its own coordinate origin.
   */
  getAllPointCloudData(): PointCloudData[] {
    return Array.from(this._pointClouds.values(), (pc) => pc.data);
  }

  /**
   * Recomputes every cloud's colours from its current data and rebuilds the
   * layers. Call after editing point attributes (e.g. classifications) in place.
   */
  refreshColors(): void {
    this.updateStyle({ hiddenClassifications: this._options.hiddenClassifications ?? new Set() });
  }

  /**
   * Gets the last computed color bounds.
   * Used for displaying accurate colorbar min/max values.
   */
  getLastComputedBounds(): { min: number; max: number } | undefined {
    return this._lastComputedBounds;
  }

  /**
   * Gets the full range of the gradient-colored values across the point clouds
   * on the manager-wide color scheme. Used as the slider range for absolute
   * color range controls.
   *
   * @returns The combined range, or undefined if no point cloud yielded one
   */
  getDataBounds(): { min: number; max: number } | undefined {
    let bounds: { min: number; max: number } | undefined;
    for (const pc of this._pointClouds.values()) {
      if (pc.dataBounds && pc.styleOverride?.colorScheme === undefined) {
        bounds = bounds
          ? { min: Math.min(bounds.min, pc.dataBounds.min), max: Math.max(bounds.max, pc.dataBounds.max) }
          : pc.dataBounds;
      }
    }
    return bounds;
  }

  /**
   * Gets merged point cloud data from all loaded point clouds.
   * Used for cross-section profile extraction.
   *
   * @returns Merged point cloud data or null if no data loaded
   */
  getMergedPointCloudData(): PointCloudData | null {
    if (this._pointClouds.size === 0) return null;

    // If only one point cloud, return it directly
    if (this._pointClouds.size === 1) {
      const [first] = this._pointClouds.values();
      return first.data;
    }

    // Merge multiple point clouds
    // Calculate total point count
    let totalPoints = 0;
    for (const pc of this._pointClouds.values()) {
      totalPoints += pc.data.pointCount;
    }

    if (totalPoints === 0) return null;

    // Use the first point cloud's coordinate origin
    const [firstPc] = this._pointClouds.values();
    const originLng = firstPc.coordinateOrigin[0];
    const originLat = firstPc.coordinateOrigin[1];

    // Allocate merged arrays
    const positions = new Float32Array(totalPoints * 3);
    const intensities = new Float32Array(totalPoints);
    const classifications = new Uint8Array(totalPoints);

    let offset = 0;
    for (const pc of this._pointClouds.values()) {
      const data = pc.data;
      const count = data.pointCount;

      // Adjust positions to common origin
      const dLng = pc.coordinateOrigin[0] - originLng;
      const dLat = pc.coordinateOrigin[1] - originLat;

      for (let i = 0; i < count; i++) {
        positions[(offset + i) * 3] = data.positions[i * 3] + dLng;
        positions[(offset + i) * 3 + 1] = data.positions[i * 3 + 1] + dLat;
        positions[(offset + i) * 3 + 2] = data.positions[i * 3 + 2];
      }

      if (data.intensities) {
        intensities.set(data.intensities.subarray(0, count), offset);
      }

      if (data.classifications) {
        classifications.set(data.classifications.subarray(0, count), offset);
      }

      offset += count;
    }

    return {
      positions,
      coordinateOrigin: [originLng, originLat, 0],
      intensities,
      classifications,
      pointCount: totalPoints,
      bounds: firstPc.data.bounds,
      hasRGB: firstPc.data.hasRGB,
      hasIntensity: true,
      hasClassification: true,
    };
  }

  /**
   * Creates a deck.gl layer for a point cloud.
   * Chunks large point clouds into multiple layers to avoid WebGL buffer limits.
   * Uses coordinateOrigin + LNGLAT_OFFSETS to maintain Float32 precision.
   * Applies the elevation filter and color scheme range filter if set.
   *
   * @param id - Point cloud id
   * @param changedFrom - First point whose data or color changed since the layers were last
   *   created, or Infinity if none did. Chunks of points before it reuse their layer data.
   *   A filter change must pass 0, since earlier points may then filter differently.
   */
  private _createLayer(id: string, changedFrom: number = 0): void {
    let pc = this._pointClouds.get(id);
    if (!pc) return;

    // Every chunk gets new data, so the layers move to new ids: deck.gl keeps the first layer
    // created under an id, and its data, alive for as long as the id is in use
    if (changedFrom === 0 && pc.chunkData.length > 0) {
      this._removeChunkLayers(id, 0, pc.chunkData.length);
      pc = { ...pc, chunkData: [], layerGeneration: (pc.layerGeneration ?? 0) + 1 };
      this._pointClouds.set(id, pc);
    }

    const { data, colors, coordinateOrigin, visible, opacityOverride, styleOverride } = pc;
    const elevationRange = this._options.elevationRange;
    const filterRange = this._options.filterRange ?? null;
    const zOffset = styleOverride?.zOffset ?? this._options.zOffset ?? 0;
    const pointSize = styleOverride?.pointSize ?? this._options.pointSize;
    const layerOpacity = opacityOverride ?? this._options.opacity;

    // If layer is not visible, don't create any layers
    if (!visible) {
      this._removeChunkLayers(id, 0, pc.chunkData.length);
      this._pointClouds.set(id, { ...pc, chunkData: [] });
      return;
    }

    // Build filtered indices list. Schemes without a continuous domain have
    // no filter values, so the range filter passes every point. When no
    // filter is active the list is left null rather than built as the
    // identity, since layers are rebuilt often and filtering is the rare case.
    // The range is in the manager-wide scheme's units, so per-cloud schemes are ignored.
    const filterValues = filterRange ? getSchemeFilterValues(data, this._options.colorScheme) : undefined;
    const rangeFilterActive = filterRange !== null && filterValues !== undefined;
    let filteredIndices: number[] | null = null;

    if (elevationRange !== null || rangeFilterActive) {
      filteredIndices = [];
      for (let i = 0; i < data.pointCount; i++) {
        const elevation = data.positions[i * 3 + 2];
        if (elevationRange !== null &&
            (elevation < elevationRange[0] || elevation > elevationRange[1])) {
          continue;
        }
        if (rangeFilterActive &&
            (filterValues[i] < filterRange[0] || filterValues[i] > filterRange[1])) {
          continue;
        }
        filteredIndices.push(i);
      }
    }
    const visibleCount = filteredIndices?.length ?? data.pointCount;

    // If no points pass the filter, don't create any layers
    if (visibleCount === 0) {
      this._removeChunkLayers(id, 0, pc.chunkData.length);
      this._pointClouds.set(id, { ...pc, chunkData: [] });
      return;
    }

    const numChunks = Math.ceil(visibleCount / CHUNK_SIZE);
    // The Z offset is applied through the origin, so unfiltered chunks can render straight
    // from the point cloud's arrays rather than copies of them
    const layerOrigin: [number, number, number] = [
      coordinateOrigin[0],
      coordinateOrigin[1],
      (coordinateOrigin[2] ?? 0) + zOffset,
    ];

    const chunkData: ChunkLayerData[] = [];
    for (let chunk = 0; chunk < numChunks; chunk++) {
      const chunkStart = chunk * CHUNK_SIZE;
      const chunkEnd = Math.min(chunkStart + CHUNK_SIZE, visibleCount);
      const chunkSize = chunkEnd - chunkStart;

      // Maps an index within this chunk back to the point's index in data.
      const toSourceIndex = (chunkIndex: number): number =>
        filteredIndices != null ? filteredIndices[chunkStart + chunkIndex] : chunkStart + chunkIndex;

      // Unchanged since its layer was created, and that layer ends where this chunk does: reuse
      // its data, so deck.gl doesn't upload it again. Under an unchanged filter, points before
      // `changedFrom` filter as they did, so filtered chunks of them hold the same points.
      const previous = pc.chunkData[chunk];
      let layerData: ChunkLayerData;
      if (toSourceIndex(chunkSize - 1) < changedFrom && previous?.length === chunkSize) {
        layerData = previous;
      } else if (filteredIndices == null) {
        layerData = createChunkLayerData(
          data.positions.subarray(chunkStart * 3, chunkEnd * 3),
          colors.subarray(chunkStart * 4, chunkEnd * 4)
        );
      } else {
        const chunkPositions = new Float32Array(chunkSize * 3);
        const chunkColors = new Uint8Array(chunkSize * 4);
        for (let i = 0; i < chunkSize; i++) {
          const srcIdx = toSourceIndex(i);

          chunkPositions[i * 3] = data.positions[srcIdx * 3];
          chunkPositions[i * 3 + 1] = data.positions[srcIdx * 3 + 1];
          chunkPositions[i * 3 + 2] = data.positions[srcIdx * 3 + 2];

          chunkColors[i * 4] = colors[srcIdx * 4];
          chunkColors[i * 4 + 1] = colors[srcIdx * 4 + 1];
          chunkColors[i * 4 + 2] = colors[srcIdx * 4 + 2];
          chunkColors[i * 4 + 3] = colors[srcIdx * 4 + 3];
        }
        layerData = createChunkLayerData(chunkPositions, chunkColors);
      }
      chunkData.push(layerData);
      const chunkPositions = layerData.attributes.getPosition.value;

      // Describes the picked point of this chunk, or null for a miss.
      const pickedPoint = (info: PickingInfo): PickedPointInfo | null => {
        if (info.index >= 0 && info.picked && info.index < chunkSize) {
          const originalIndex = toSourceIndex(info.index);
          const pointInfo: PickedPointInfo = {
            pointCloudId: id,
            index: originalIndex,
            longitude: coordinateOrigin[0] + chunkPositions[info.index * 3],
            latitude: coordinateOrigin[1] + chunkPositions[info.index * 3 + 1],
            elevation: chunkPositions[info.index * 3 + 2] + zOffset,
            x: info.x,
            y: info.y,
          };

          if (data.intensities) {
            pointInfo.intensity = data.intensities[originalIndex];
          }

          if (data.classifications) {
            pointInfo.classification = data.classifications[originalIndex];
          }

          // Add RGB colors if available
          if (data.colors && data.hasRGB) {
            pointInfo.red = data.colors[originalIndex * 4];
            pointInfo.green = data.colors[originalIndex * 4 + 1];
            pointInfo.blue = data.colors[originalIndex * 4 + 2];
          }

          // Add all extra attributes dynamically
          if (data.extraAttributes) {
            const attributes: Record<string, number> = {};
            for (const [name, arr] of Object.entries(data.extraAttributes)) {
              if (arr && originalIndex < arr.length) {
                attributes[name] = arr[originalIndex];
              }
            }
            if (Object.keys(attributes).length > 0) {
              pointInfo.attributes = attributes;
            }
          }

          return pointInfo;
        }
        return null;
      };
      const handleHover = (info: PickingInfo) => {
        this._options.onHover?.(pickedPoint(info));
      };
      const handleClick = (info: PickingInfo) => {
        const point = pickedPoint(info);
        if (point) this._options.onClick?.(point);
      };

      // Create a unique data fingerprint to force deck.gl to update
      const elevationKey = elevationRange ? `${elevationRange[0]}-${elevationRange[1]}` : 'none';
      const filterKey = filterRange ? `${filterRange[0]}-${filterRange[1]}` : 'none';

      const layerId = this._layerId(id, chunk);
      const layer = new PointCloudLayer({
        id: layerId,
        coordinateSystem: COORDINATE_SYSTEM.LNGLAT_OFFSETS,
        coordinateOrigin: layerOrigin,
        data: layerData,
        ...this._getPointSizeProps(pointSize, coordinateOrigin[1]),
        opacity: layerOpacity,
        getNormal: [0, 0, 1],
        pickable: this._options.pickable,
        onHover: this._options.pickable ? handleHover : undefined,
        onClick: this._options.pickable ? handleClick : undefined,
        autoHighlight: this._options.pickable,
        highlightColor: [255, 255, 0, 200],
        // Force update when these values change
        updateTriggers: {
          getPosition: [elevationKey, filterKey, chunkSize],
          getColor: [elevationKey, filterKey, chunkSize],
        },
      });

      this._deckOverlay.addLayer(layerId, layer);
    }

    this._removeChunkLayers(id, numChunks, pc.chunkData.length);
    this._pointClouds.set(id, { ...pc, chunkData });
  }

  /**
   * Removes a point cloud's chunk layers `from` to `to`, exclusive.
   */
  private _removeChunkLayers(id: string, from: number, to: number): void {
    for (let chunk = from; chunk < to; chunk++) {
      this._deckOverlay.removeLayer(this._layerId(id, chunk));
    }
  }

  /**
   * Gets the deck.gl layer id of a point cloud's chunk.
   */
  private _layerId(id: string, chunk: number): string {
    const generation = this._pointClouds.get(id)?.layerGeneration ?? 0;
    return generation === 0 ? `pointcloud-${id}-chunk${chunk}` : `pointcloud-${id}-g${generation}-chunk${chunk}`;
  }

  /**
   * Gets the deck.gl size props for a point size at the given latitude.
   */
  private _getPointSizeProps(
    pointSize: number,
    latitudeDeg: number,
  ): { pointSize: number; sizeUnits: 'pixels' | 'meters' } {
    const { pointSizeReferenceZoom, minPointSizeMeters } = this._options;
    if (pointSizeReferenceZoom === undefined) {
      return { pointSize, sizeUnits: 'pixels' };
    }
    return {
      pointSize: pointSizeMeters(pointSize, pointSizeReferenceZoom, latitudeDeg, minPointSizeMeters ?? 0),
      sizeUnits: 'meters',
    };
  }

  /**
   * Updates all layers with current options.
   *
   * @param changedFrom - First point whose data or color changed, or Infinity if none did
   */
  private _updateAllLayers(changedFrom: number = 0): void {
    for (const id of this._pointClouds.keys()) {
      this._createLayer(id, changedFrom);
    }
  }
}

/**
 * Drops unset fields from a style override, returning null when nothing is
 * overridden, so an empty override behaves exactly like no override.
 */
function normalizeStyleOverride(
  style: PointCloudStyleOverride | null | undefined,
): PointCloudStyleOverride | null {
  if (!style) return null;
  const entries = Object.entries(style).filter(([, value]) => value !== undefined);
  return entries.length ? cloneStyleOverride(Object.fromEntries(entries) as PointCloudStyleOverride) : null;
}

/**
 * Copies a style override, including its nested color settings, so the stored
 * override never shares mutable objects with a caller.
 */
function cloneStyleOverride(style: PointCloudStyleOverride | null): PointCloudStyleOverride | null {
  if (!style) return null;
  const copy = { ...style };
  if (style.colorRange) copy.colorRange = { ...style.colorRange };
  if (typeof style.colorScheme === 'object') {
    const { colors, domain } = style.colorScheme;
    copy.colorScheme = {
      ...style.colorScheme,
      ...(colors && { colors: [...colors] }),
      ...(domain && { domain: [domain[0], domain[1]] }),
    };
  }
  return copy;
}

/** Whether two overrides have the same color settings, compared by value. */
function sameColorOverrides(
  a: PointCloudStyleOverride | null,
  b: PointCloudStyleOverride | null,
): boolean {
  return COLOR_OVERRIDE_KEYS.every((key) => JSON.stringify(a?.[key]) === JSON.stringify(b?.[key]));
}
