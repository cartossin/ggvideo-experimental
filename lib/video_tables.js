// The viewer's two tables of a folder's videos, as one packed file.
//
// The viewer needs `videos` (the manifest's map, one entry per video) and
// `videoAtlas` (the atlas's _video.json: where each video's tile is in each
// tier's sheets). As JSON in the page they were 340 bytes a video, 3.4 MB
// for 10,000, in a page that may not be cached (it differs for an admin),
// so every page view sent them from this server, CDN or not; and each name
// was written four times. They are now gg/_videos.bin, packed the way the
// photo list is (_imagemap.bin): each name once, the rest as columns of
// numbers. The page names it with ?v=<version>, a hash of its bytes, and an
// answer to that URL may be kept for good by browsers and a CDN: other
// tables get another URL. The viewer fetches it beside the photo list and
// unpacks it into the same two objects (gallery.js unpackVideoTables, which
// must stay in step with unpackVideoTables here).
//
// Layout, little-endian, every section starting on a multiple of 8:
//
//   'GGVT' | version u16 | 0 u16 | headerBytes u32 | header (JSON, UTF-8)
//   names        count NUL-terminated UTF-8 names (header.namesBytes)
//   duration     u32 x count, milliseconds (header.durationsInMs), or
//                f64 x count, seconds, when one is not a whole millisecond
//   firstVersion f64 x count   firstFrame.version read as base 36, 0: none
//   width        u16 x count
//   height       u16 x count
//   flags        u16 x count   FLAG_* below
//   webVersion   f64 x header.webVersions   one per video with FLAG_WEB_VERSION, in order
//   storyboards  per video with FLAG_STORYBOARD, in order (header.storyboards of them):
//                interval f64 x n | version f64 x n |
//                count, width, height, columns, rows: u16 x n each
//   atlasOrder   u32 x header.atlasCount   the atlas's names, as indexes into
//                names; left out when the atlas's names are the first
//                atlasCount names in order (header.atlasInNameOrder), as
//                they are unless the atlas is older than the manifest
//   one per packed tier, in header.atlas.tiers order:
//                u16 x 4 x atlasCount   sheet, x, y, width; sheet 0xFFFF: no
//                tile. Every tile is tier.tileHeight tall; a tier with a
//                shorter tile (a video wider than 4:1) has
//                tier.tileHeight null and u16 x 5: sheet, x, y, width, height
//
// header: { count, namesBytes, durationsInMs, webVersions, storyboards,
//   atlasCount, atlasInNameOrder,
//   suffix: { web, first, storyboardSheet: [before, after], storyboardTimes },
//   atlas: _video.json without names, each tier without tiles but with
//          packed: true and tileHeight (a tier that does not fit u16 keeps
//          its tiles here, packed: false), dir added; or null,
//   odd: { "<name>": the entry as it is } }
//
// File names are not stored: a web copy is <name><suffix.web>, a first-frame
// still <name><suffix.first>, storyboard sheet k <name>.sb<k>.avif. An
// entry the columns cannot say exactly (a number out of range, a field
// this file does not know) goes whole into header.odd; packing ends by
// unpacking its own bytes and comparing, so what the viewer gets is what
// the manifest says, whatever a later version adds to an entry.
//
// Nothing is written to disk: the bytes are made from the committed
// manifest and the atlas's _video.json, both already in memory, and kept
// until one of them is replaced. A folder without videos has no such file.

import crypto from 'crypto';
import { WEB_COPY_SUFFIX } from './videos.js';
import { firstFrameName } from './first_frame.js';
import { storyboardSheetName, storyboardTimesName } from './storyboard.js';

export const VIDEO_TABLES_FILE = '_videos.bin';
const MAGIC = 'GGVT';
const FORMAT_VERSION = 2;
const NO_TILE = 0xFFFF;
const TILE_NUMBERS = 5;

const FLAG_IN_VIDEOS = 1;          // the name is a key of videos (an atlas may still show one that is not)
const FLAG_HAS_AUDIO = 2;
const FLAG_WEB = 4;                // web is <name><suffix.web>; otherwise null
const FLAG_WEB_VERSION = 8;
const FLAG_LOOPS_KEY = 16;         // the entry has `loops`
const FLAG_LOOPS = 32;             // and it is true
const FLAG_STORYBOARD = 64;
const FLAG_STORYBOARD_NULL = 128;  // `storyboard: null`, as opposed to no such key
const FLAG_FIRST_FRAME = 256;
const FLAG_FIRST_FRAME_NULL = 512;

// What follows a video's name in its files' names, asked of the modules
// that name them (the name functions with an empty name), so the viewer is
// told and neither it nor this file has its own idea of them.
const SHEET_NUMBER_HERE = '\0';
const SUFFIX = {
  web: WEB_COPY_SUFFIX,
  first: firstFrameName(''),
  storyboardSheet: storyboardSheetName('', SHEET_NUMBER_HERE).split(SHEET_NUMBER_HERE),
  storyboardTimes: storyboardTimesName(''),
};

// A version string ("mwy9zk79", a time in base 36) as a number, or null if
// it is not one that comes back the same.
function versionNumber(text) {
  if (typeof text !== 'string' || !/^[0-9a-z]+$/.test(text)) return null;
  const number = parseInt(text, 36);
  return Number.isSafeInteger(number) && number > 0 && number.toString(36) === text ? number : null;
}

// The same value with every object's keys in order, as text: two values
// are the same data exactly when these are equal.
function canonical(value) {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
  }
  return JSON.stringify(value);
}

function padded(length) { return (length + 7) & ~7; }

// ---------- packing ----------

// The flags of one videos entry and its numbers; what cannot be said is
// left 0 and found by the comparison in packVideoTables.
function columnsOf(entry) {
  const row = { flags: FLAG_IN_VIDEOS, duration: 0, width: 0, height: 0, firstVersion: 0, webVersion: 0, storyboard: null };
  if (typeof entry.duration === 'number') row.duration = entry.duration;
  if (Number.isInteger(entry.width)) row.width = entry.width;
  if (Number.isInteger(entry.height)) row.height = entry.height;
  if (entry.hasAudio === true) row.flags |= FLAG_HAS_AUDIO;
  if (typeof entry.web === 'string') row.flags |= FLAG_WEB;
  if ('webVersion' in entry) { row.flags |= FLAG_WEB_VERSION; row.webVersion = versionNumber(entry.webVersion) || 0; }
  if ('loops' in entry) { row.flags |= FLAG_LOOPS_KEY; if (entry.loops === true) row.flags |= FLAG_LOOPS; }
  if (entry.storyboard === null) row.flags |= FLAG_STORYBOARD_NULL;
  else if (entry.storyboard && typeof entry.storyboard === 'object') {
    const s = entry.storyboard;
    row.flags |= FLAG_STORYBOARD;
    row.storyboard = { interval: Number(s.interval) || 0, version: versionNumber(s.version) || 0,
      count: s.count | 0, width: s.width | 0, height: s.height | 0, columns: s.columns | 0, rows: s.rows | 0 };
  }
  if (entry.firstFrame === null) row.flags |= FLAG_FIRST_FRAME_NULL;
  else if (entry.firstFrame && typeof entry.firstFrame === 'object') {
    row.flags |= FLAG_FIRST_FRAME;
    row.firstVersion = versionNumber(entry.firstFrame.version) || 0;
  }
  return row;
}

// One tier's tiles as { numbers: u16 x 4 or 5 x count, tileHeight }, or null
// if a tile does not fit u16. tileHeight is the height every tile has (4
// numbers a tile), or null when they differ (5 numbers a tile).
function packedTiles(tiles, count) {
  if (!Array.isArray(tiles) || tiles.length !== count) return null;
  let tileHeight;   // undefined: no tile seen yet; null: they differ
  for (const tile of tiles) {
    if (tile === null) continue;
    if (!Array.isArray(tile) || tile.length !== TILE_NUMBERS) return null;
    if (tile.some(number => !Number.isInteger(number) || number < 0 || number >= NO_TILE)) return null;
    if (tileHeight === undefined) tileHeight = tile[TILE_NUMBERS - 1];
    else if (tileHeight !== tile[TILE_NUMBERS - 1]) tileHeight = null;
  }
  if (tileHeight === undefined) tileHeight = null;
  const perTile = tileHeight === null ? TILE_NUMBERS : TILE_NUMBERS - 1;
  const numbers = new Uint16Array(count * perTile);
  for (let i = 0; i < count; i++) {
    if (tiles[i] === null) { numbers[i * perTile] = NO_TILE; continue; }
    for (let k = 0; k < perTile; k++) numbers[i * perTile + k] = tiles[i][k];
  }
  return { numbers, tileHeight };
}

// A duration in whole milliseconds, if it is one that comes back the same.
function wholeMilliseconds(seconds) {
  const ms = Math.round(seconds * 1000);
  return ms >= 0 && ms <= 0xFFFFFFFF && ms / 1000 === seconds ? ms : null;
}

function bytesOf(typedArray) { return Buffer.from(typedArray.buffer, typedArray.byteOffset, typedArray.byteLength); }

// videos: the manifest's map (or null); videoAtlas: _video.json with dir
// added (or null). odd: names whose entries go whole into the header.
function pack(videos, videoAtlas, odd) {
  videos = videos || {};
  const names = Object.keys(videos);
  const indexOfName = new Map(names.map((name, i) => [name, i]));
  const atlasNames = videoAtlas ? videoAtlas.names : [];
  for (const name of atlasNames) {
    if (!indexOfName.has(name)) { indexOfName.set(name, names.length); names.push(name); }
  }
  const count = names.length;
  const duration = new Float64Array(count), firstVersion = new Float64Array(count);
  const width = new Uint16Array(count), height = new Uint16Array(count), flags = new Uint16Array(count);
  const webVersions = [], storyboards = [];
  names.forEach((name, i) => {
    if (!Object.prototype.hasOwnProperty.call(videos, name)) return;
    const row = columnsOf(videos[name]);
    duration[i] = row.duration; firstVersion[i] = row.firstVersion;
    width[i] = row.width; height[i] = row.height; flags[i] = row.flags;
    if (row.flags & FLAG_WEB_VERSION) webVersions.push(row.webVersion);
    if (row.storyboard) storyboards.push(row.storyboard);
  });
  const storyboardColumn = (field, Kind) => bytesOf(Kind.from(storyboards.map(s => s[field])));

  let atlasHeader = null;
  const tierSections = [];
  if (videoAtlas) {
    const tiers = {};
    for (const [tierName, tier] of Object.entries(videoAtlas.tiers || {})) {
      const packed = packedTiles(tier.tiles, atlasNames.length);
      if (packed) {
        tiers[tierName] = { ...tier, tiles: undefined, packed: true, tileHeight: packed.tileHeight };
        tierSections.push(bytesOf(packed.numbers));
      }
      else tiers[tierName] = { ...tier, packed: false };
    }
    atlasHeader = { ...videoAtlas, names: undefined, tiers };
  }

  const nameBytes = Buffer.concat(names.map(name => Buffer.from(name + '\0')));
  const oddEntries = {};
  for (const name of odd) oddEntries[name] = videos[name];
  const durationsInMs = duration.every(seconds => wholeMilliseconds(seconds) !== null);
  const durationBytes = durationsInMs ? bytesOf(Uint32Array.from(duration, wholeMilliseconds)) : bytesOf(duration);
  const atlasInNameOrder = atlasNames.every((name, i) => names[i] === name);
  const atlasOrderBytes = atlasInNameOrder ? Buffer.alloc(0) : bytesOf(Uint32Array.from(atlasNames.map(name => indexOfName.get(name))));
  const header = Buffer.from(JSON.stringify({
    count, namesBytes: nameBytes.length, durationsInMs, webVersions: webVersions.length, storyboards: storyboards.length,
    atlasCount: atlasNames.length, atlasInNameOrder, suffix: SUFFIX, atlas: atlasHeader, odd: oddEntries,
  }));
  const start = Buffer.alloc(12);
  start.write(MAGIC, 0, 'latin1');
  start.writeUInt16LE(FORMAT_VERSION, 4);
  start.writeUInt32LE(header.length, 8);
  const sections = [
    Buffer.concat([start, header]), nameBytes,
    durationBytes, bytesOf(firstVersion), bytesOf(width), bytesOf(height), bytesOf(flags),
    bytesOf(Float64Array.from(webVersions)),
    storyboardColumn('interval', Float64Array), storyboardColumn('version', Float64Array),
    storyboardColumn('count', Uint16Array), storyboardColumn('width', Uint16Array), storyboardColumn('height', Uint16Array),
    storyboardColumn('columns', Uint16Array), storyboardColumn('rows', Uint16Array),
    atlasOrderBytes,
    ...tierSections,
  ];
  return Buffer.concat(sections.map(section => Buffer.concat([section, Buffer.alloc(padded(section.length) - section.length)])));
}

// ---------- unpacking (the viewer's unpackVideoTables, kept in step) ----------

export function unpackVideoTables(buffer) {
  const bytes = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]) !== MAGIC) throw new Error('video tables: bad magic');
  if (view.getUint16(4, true) !== FORMAT_VERSION) throw new Error('video tables: unknown version');
  const headerBytes = view.getUint32(8, true);
  const decoder = new TextDecoder();
  const header = JSON.parse(decoder.decode(bytes.subarray(12, 12 + headerBytes)));
  let at = padded(12 + headerBytes);
  const count = header.count;

  const names = new Array(count);
  let position = at;
  for (let i = 0; i < count; i++) {
    let end = position;
    while (bytes[end] !== 0) end++;
    names[i] = decoder.decode(bytes.subarray(position, end));
    position = end + 1;
  }
  at = padded(at + header.namesBytes);

  const f64 = n => { const start = at; at = padded(at + n * 8); return i => view.getFloat64(start + i * 8, true); };
  const u16 = n => { const start = at; at = padded(at + n * 2); return i => view.getUint16(start + i * 2, true); };
  const u32 = n => { const start = at; at = padded(at + n * 4); return i => view.getUint32(start + i * 4, true); };
  const milliseconds = header.durationsInMs ? u32(count) : null;
  const duration = milliseconds ? (i => milliseconds(i) / 1000) : f64(count);
  const firstVersion = f64(count);
  const width = u16(count), height = u16(count), flags = u16(count);
  const webVersion = f64(header.webVersions);
  const S = header.storyboards;
  const sbInterval = f64(S), sbVersion = f64(S), sbCount = u16(S), sbWidth = u16(S), sbHeight = u16(S), sbColumns = u16(S), sbRows = u16(S);

  const videos = {};
  let webVersionsRead = 0, storyboardsRead = 0;
  for (let i = 0; i < count; i++) {
    const f = flags(i), name = names[i];
    const w = (f & FLAG_WEB_VERSION) ? webVersionsRead++ : -1;
    const s = (f & FLAG_STORYBOARD) ? storyboardsRead++ : -1;
    if (!(f & FLAG_IN_VIDEOS)) continue;
    const entry = { duration: duration(i), web: (f & FLAG_WEB) ? name + header.suffix.web : null };
    if (w >= 0) entry.webVersion = webVersion(w).toString(36);
    entry.hasAudio = !!(f & FLAG_HAS_AUDIO);
    entry.width = width(i);
    entry.height = height(i);
    if (f & FLAG_LOOPS_KEY) entry.loops = !!(f & FLAG_LOOPS);
    if (f & FLAG_STORYBOARD_NULL) entry.storyboard = null;
    if (s >= 0) {
      const sheets = [];
      const sheetCount = Math.ceil(sbCount(s) / (sbColumns(s) * sbRows(s)));
      for (let k = 0; k < sheetCount; k++) sheets.push(name + header.suffix.storyboardSheet[0] + k + header.suffix.storyboardSheet[1]);
      entry.storyboard = { interval: sbInterval(s), count: sbCount(s), width: sbWidth(s), height: sbHeight(s),
        columns: sbColumns(s), rows: sbRows(s), version: sbVersion(s).toString(36), sheets, times: name + header.suffix.storyboardTimes };
    }
    if (f & FLAG_FIRST_FRAME_NULL) entry.firstFrame = null;
    if (f & FLAG_FIRST_FRAME) entry.firstFrame = { file: name + header.suffix.first, version: firstVersion(i).toString(36) };
    videos[name] = entry;
  }
  for (const name of Object.keys(header.odd)) videos[name] = header.odd[name];

  let videoAtlas = null;
  if (header.atlas) {
    const atlasCount = header.atlasCount;
    const order = header.atlasInNameOrder ? (i => i) : u32(atlasCount);
    const atlasNames = new Array(atlasCount);
    for (let i = 0; i < atlasCount; i++) atlasNames[i] = names[order(i)];
    videoAtlas = header.atlas;
    videoAtlas.names = atlasNames;
    for (const tierName of Object.keys(videoAtlas.tiers)) {
      const tier = videoAtlas.tiers[tierName];
      const wasPacked = tier.packed, tileHeight = tier.tileHeight;
      delete tier.packed;
      delete tier.tileHeight;
      if (!wasPacked) continue;
      const perTile = tileHeight === null ? TILE_NUMBERS : TILE_NUMBERS - 1;
      const numbers = u16(atlasCount * perTile);
      tier.tiles = new Array(atlasCount);
      for (let i = 0; i < atlasCount; i++) {
        const base = i * perTile;
        tier.tiles[i] = numbers(base) === NO_TILE ? null
          : [numbers(base), numbers(base + 1), numbers(base + 2), numbers(base + 3), tileHeight === null ? numbers(base + 4) : tileHeight];
      }
    }
  }
  return { videos, videoAtlas };
}

// ---------- the file ----------

// The packed bytes of these tables, proved to unpack to exactly them: any
// videos entry that comes back different is put whole into the header and
// the tables are packed again.
export function packVideoTables(videos, videoAtlas) {
  videos = videos || {};
  let bytes = pack(videos, videoAtlas, []);
  let back = unpackVideoTables(bytes);
  const odd = Object.keys(videos).filter(name => canonical(back.videos[name]) !== canonical(videos[name]));
  if (odd.length) {
    bytes = pack(videos, videoAtlas, odd);
    back = unpackVideoTables(bytes);
  }
  if (canonical(back.videos) !== canonical(videos) || canonical(back.videoAtlas) !== canonical(videoAtlas)) {
    throw new Error('video tables: the packed file does not unpack to the tables it was made from');
  }
  return bytes;
}

// galleryAbs -> { videos, videoAtlasMeta, dir, tables }: the manifest's
// videos object and the atlas meta the bytes were made from. Both are
// replaced, never changed in place, when a commit changes them.
const made = new Map();

// { bytes: Buffer, version } for a folder with videos, or null. videos is
// the manifest's map; videoAtlasMeta the atlas's _video.json or null; dir
// its "video_<id>" directory.
export function videoTablesFor(galleryAbs, videos, videoAtlasMeta, dir) {
  const hasVideos = !!videos && Object.keys(videos).length > 0;
  if (!hasVideos && !videoAtlasMeta) { made.delete(galleryAbs); return null; }
  const kept = made.get(galleryAbs);
  if (kept && kept.videos === videos && kept.videoAtlasMeta === videoAtlasMeta && kept.dir === dir) return kept.tables;
  const bytes = packVideoTables(videos, videoAtlasMeta ? { ...videoAtlasMeta, dir } : null);
  const version = crypto.createHash('sha256').update(bytes).digest('base64url').slice(0, 22);
  const tables = { bytes, version };
  made.set(galleryAbs, { videos, videoAtlasMeta, dir, tables });
  return tables;
}
