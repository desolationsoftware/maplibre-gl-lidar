import { Las, type View } from 'copc';
import type { LazPerf } from 'laz-perf';
import proj4 from 'proj4';
import type { AttributeArray, ExtraPointAttributes } from './types';
import { clampLatLng } from '../utils/helpers';
import { getLazPerf } from './laz-perf';

// Register common projected coordinate systems that might not have WKT in files
// EPSG:2180 - ETRS89 / Poland CS92 (commonly used in Poland)
proj4.defs('EPSG:2180', '+proj=tmerc +lat_0=0 +lon_0=19 +k=0.9993 +x_0=500000 +y_0=-5300000 +ellps=GRS80 +towgs84=0,0,0,0,0,0,0 +units=m +no_defs +type=crs');

/**
 * Configuration for attribute storage types
 */
export interface AttributeConfig {
  arrayType: 'float64' | 'float32' | 'uint32' | 'uint16' | 'uint8' | 'int32' | 'int16' | 'int8';
}

/**
 * Known LAS dimension configurations
 */
export const DIMENSION_CONFIGS: Record<string, AttributeConfig> = {
  'GpsTime': { arrayType: 'float64' },
  'ReturnNumber': { arrayType: 'uint8' },
  'NumberOfReturns': { arrayType: 'uint8' },
  'ScanDirectionFlag': { arrayType: 'uint8' },
  'EdgeOfFlightLine': { arrayType: 'uint8' },
  'ScanAngleRank': { arrayType: 'int8' },
  'ScanAngle': { arrayType: 'float32' },
  'UserData': { arrayType: 'uint8' },
  'PointSourceId': { arrayType: 'uint16' },
  'ScannerChannel': { arrayType: 'uint8' },
  'Synthetic': { arrayType: 'uint8' },
  'KeyPoint': { arrayType: 'uint8' },
  'Withheld': { arrayType: 'uint8' },
  'Overlap': { arrayType: 'uint8' },
  'ClassFlags': { arrayType: 'uint8' },
  'Nir': { arrayType: 'uint16' },
  'NearInfrared': { arrayType: 'uint16' },
  'OriginId': { arrayType: 'uint32' },
};

/**
 * Core dimensions that are handled separately
 */
export const CORE_DIMENSIONS = new Set([
  'X', 'Y', 'Z',
  'Intensity',
  'Classification',
  'Red', 'Green', 'Blue',
]);

/**
 * Creates a typed array of the appropriate type
 */
export function createAttributeArray(type: AttributeConfig['arrayType'], length: number): AttributeArray {
  switch (type) {
    case 'float64':
      return new Float64Array(length);
    case 'float32':
      return new Float32Array(length);
    case 'uint32':
      return new Uint32Array(length);
    case 'uint16':
      return new Uint16Array(length);
    case 'uint8':
      return new Uint8Array(length);
    case 'int32':
      return new Int32Array(length);
    case 'int16':
      return new Int16Array(length);
    case 'int8':
      return new Int8Array(length);
    default:
      return new Float32Array(length);
  }
}

/** copc.js's Las.Header.parse requires at least the length of a LAS 1.4 header. */
const MIN_LAS_HEADER_LENGTH = 375;

/** Offsets of the LAS major and minor version bytes. */
const LAS_MAJOR_VERSION_OFFSET = 24;
const LAS_MINOR_VERSION_OFFSET = 25;

/**
 * Whether copc.js can parse a LAS file's header. It only supports LAS 1.2 and 1.4.
 *
 * @param bytes - The LAS file's bytes
 */
export function isCopcSupportedVersion(bytes: Uint8Array): boolean {
  const major = bytes[LAS_MAJOR_VERSION_OFFSET];
  const minor = bytes[LAS_MINOR_VERSION_OFFSET];
  return major === 1 && (minor === 2 || minor === 4);
}

/**
 * A whole LAZ file, used for EPT nodes.
 */
export interface LazFileSource {
  kind: 'file';
  bytes: Uint8Array;
}

/**
 * One compressed chunk of a COPC file. The chunk has no header of its own, so the file's
 * header and extra bytes come with it.
 */
export interface CopcChunkSource {
  kind: 'chunk';
  bytes: Uint8Array;
  pointCount: number;
  header: Las.Header;
  eb: Las.ExtraBytes[];
}

/**
 * Compressed point data to decode.
 */
export type LazSource = LazFileSource | CopcChunkSource;

export interface DecodeRequest {
  source: LazSource;
  coordinateOrigin: [ number, number, number ];
  /** proj4 definition of the source CRS, or null when no transform to lng/lat is needed. */
  projection: string | null;
  verticalUnitFactor: number;
  includeColors: boolean;
  /** Extra dimensions to decode where the data has them, or null for all of them. */
  extraDimensions: string[] | null;
}

/**
 * A loader's point buffers.
 */
export interface PointBuffers {
  positions: Float32Array;
  intensities: Float32Array;
  classifications: Uint8Array;
  colors: Uint8Array | null;
  extraAttributes: ExtraPointAttributes;
}

/**
 * Decoded points, read one dimension at a time.
 */
export interface PointView {
  pointCount: number;
  dimensions: Record<string, unknown>;
  getter: (name: string) => (index: number) => number;
}

export interface DecodeMessage {
  id: number;
  request: DecodeRequest;
}

/** A failed decode hands its bytes back, so they can be decoded on the main thread. */
export type DecodeReply =
  | { id: number; decoded: PointBuffers }
  | { id: number; error: string; bytes: Uint8Array };

const transforms = new Map<string, (coord: [ number, number ]) => [ number, number ]>();

function getTransform(projection: string): (coord: [ number, number ]) => [ number, number ] {
  let transform = transforms.get(projection);
  if (!transform) {
    const converter = proj4(projection, 'EPSG:4326');
    transform = (coord) => converter.forward(coord) as [ number, number ];
    transforms.set(projection, transform);
  }
  return transform;
}

async function createView(source: LazSource, lazPerf: LazPerf): Promise<View> {
  switch (source.kind) {
    case 'file':
      return createFileView(source, lazPerf);
    case 'chunk':
      return createChunkView(source, lazPerf);
  }
}

async function createChunkView(source: CopcChunkSource, lazPerf: LazPerf): Promise<View> {
  const { header, eb } = source;
  const pointData = await Las.PointData.decompressChunk(source.bytes, {
    pointCount: source.pointCount,
    pointDataRecordFormat: header.pointDataRecordFormat,
    pointDataRecordLength: header.pointDataRecordLength,
  }, lazPerf);
  return Las.View.create(pointData, header, eb);
}

async function createFileView(source: LazFileSource, lazPerf: LazPerf): Promise<View> {
  // Small LAS 1.2 files can be shorter than the header length copc.js requires
  let bytes = source.bytes;
  if (bytes.byteLength < MIN_LAS_HEADER_LENGTH) {
    const padded = new Uint8Array(MIN_LAS_HEADER_LENGTH);
    padded.set(bytes);
    bytes = padded;
  }
  const header = Las.Header.parse(bytes);
  const vlrs = await Las.Vlr.walk(async (begin, end) => bytes.subarray(begin, end), header);
  const ebVlr = Las.Vlr.find(vlrs, 'LASF_Spec', 4);
  const eb = ebVlr
    ? Las.ExtraBytes.parse(bytes.subarray(ebVlr.contentOffset, ebVlr.contentOffset + ebVlr.contentLength))
    : [];
  const pointData = await Las.PointData.decompressFile(bytes, lazPerf);
  return Las.View.create(pointData, header, eb);
}

/**
 * Decompresses LAZ point data and converts it to the layout of a loader's buffers. Runs in a
 * web worker, or on the main thread when workers are unavailable.
 */
export async function decodeLazPoints(request: DecodeRequest): Promise<PointBuffers> {
  return viewToPointBuffers(await createView(request.source, await getLazPerf()), request);
}

/**
 * Converts decoded points to the layout of a loader's buffers.
 *
 * @param view - The decoded points
 * @param request - How to convert them
 */
export function viewToPointBuffers(view: PointView, request: DecodeRequest): PointBuffers {
  const { coordinateOrigin, verticalUnitFactor, projection } = request;
  const pointCount = view.pointCount;

  const extraNames = request.extraDimensions
    ?? Object.keys(view.dimensions).filter((name) => !CORE_DIMENSIONS.has(name));
  const extraAttributes: ExtraPointAttributes = {};
  const extraGetters: [ AttributeArray, (i: number) => number ][] = [];
  for (const name of extraNames) {
    if (name in view.dimensions) {
      const arr = createAttributeArray(DIMENSION_CONFIGS[name]?.arrayType ?? 'float32', pointCount);
      extraAttributes[name] = arr;
      extraGetters.push([ arr, view.getter(name) ]);
    }
  }

  const toLngLat = projection ? getTransform(projection) : null;
  const positions = new Float32Array(pointCount * 3);
  const intensities = new Float32Array(pointCount);
  const classifications = new Uint8Array(pointCount);
  const colors = request.includeColors ? new Uint8Array(pointCount * 4) : null;

  const xGetter = view.getter('X');
  const yGetter = view.getter('Y');
  const zGetter = view.getter('Z');
  const intensityGetter = view.getter('Intensity');
  const classGetter = view.getter('Classification');
  const hasColor = !!colors && 'Red' in view.dimensions;
  const redGetter = hasColor ? view.getter('Red') : null;
  const greenGetter = hasColor ? view.getter('Green') : null;
  const blueGetter = hasColor ? view.getter('Blue') : null;
  // LAS colors should be 16-bit, but some files store 8-bit values
  const colorShift = redGetter && greenGetter && blueGetter
    && hasTwoByteColor(pointCount, redGetter, greenGetter, blueGetter) ? 8 : 0;

  for (let i = 0; i < pointCount; i++) {
    const x = xGetter(i);
    const y = yGetter(i);
    const z = zGetter(i);

    // Transform coordinates to WGS84 if needed
    if (toLngLat) {
      const [ rawLng, rawLat ] = toLngLat([ x, y ]);
      const [ lng, lat ] = clampLatLng(rawLng, rawLat, '');
      positions[i * 3] = lng - coordinateOrigin[0];
      positions[i * 3 + 1] = lat - coordinateOrigin[1];
      positions[i * 3 + 2] = z * verticalUnitFactor;
    } else {
      positions[i * 3] = x - coordinateOrigin[0];
      positions[i * 3 + 1] = y - coordinateOrigin[1];
      positions[i * 3 + 2] = z;
    }

    // Intensity (normalize to 0-1)
    intensities[i] = intensityGetter(i) / 65535;

    // Classification
    classifications[i] = classGetter(i);

    // Color (if available)
    if (colors && redGetter && greenGetter && blueGetter) {
      colors[i * 4] = redGetter(i) >> colorShift;
      colors[i * 4 + 1] = greenGetter(i) >> colorShift;
      colors[i * 4 + 2] = blueGetter(i) >> colorShift;
      colors[i * 4 + 3] = 255;
    }

    // Extra attributes
    for (const [ arr, getter ] of extraGetters) {
      arr[i] = getter(i);
    }
  }

  return { positions, intensities, classifications, colors, extraAttributes };
}

/**
 * Whether any color channel uses more than 8 bits, i.e. the colors are 16-bit.
 */
function hasTwoByteColor(
  pointCount: number,
  red: (i: number) => number,
  green: (i: number) => number,
  blue: (i: number) => number,
): boolean {
  for (let i = 0; i < pointCount; i++) {
    if (red(i) > 255 || green(i) > 255 || blue(i) > 255) {
      return true;
    }
  }
  return false;
}

/**
 * The buffers holding decoded points, so they can be transferred rather than copied.
 */
export function decodedTransferables(decoded: PointBuffers): ArrayBuffer[] {
  const arrays = [
    decoded.positions,
    decoded.intensities,
    decoded.classifications,
    ...(decoded.colors ? [ decoded.colors ] : []),
    ...Object.values(decoded.extraAttributes),
  ];
  return arrays.map((array) => array.buffer as ArrayBuffer);
}

/**
 * Copies decoded points into a loader's buffers. Only the extra attributes the buffers have
 * are copied.
 *
 * @param decoded - Decoded points
 * @param startIndex - Buffer index of the first point
 * @param buffers - Buffers to fill
 */
export function writeDecodedPoints(decoded: PointBuffers, startIndex: number, buffers: PointBuffers): void {
  buffers.positions.set(decoded.positions, startIndex * 3);
  buffers.intensities.set(decoded.intensities, startIndex);
  buffers.classifications.set(decoded.classifications, startIndex);
  if (buffers.colors && decoded.colors) {
    buffers.colors.set(decoded.colors, startIndex * 4);
  }
  for (const [ name, array ] of Object.entries(buffers.extraAttributes)) {
    const values = decoded.extraAttributes[name];
    if (values) {
      array.set(values, startIndex);
    }
  }
}
