// Poster sheets: the stills beside a mosaic sheet. In the tiers of
// POSTER_TIERS (h200), each mosaic sheet of the video atlas
// (video_atlas.js) has poster sheets, each a band of POSTER_BAND_ROWS of
// its rows, as wide as the mosaic, with every tile's poster at that tile's
// rectangle, so the grid draws the posters of a screen of video tiles from
// a few images instead of one file per video, and a tile's poster and its
// moving picture are cut from the same place.
//
// Why bands of two rows, not the whole mosaic: a mosaic of 100 to 140
// posters is about two screens of a mixed folder, and on a slow link the
// screen waited for the half it did not show (10 Mbit/s: a folder of
// photos and videos sharp after 4.3 s with whole sheets, 3.0 s with a
// file per tile). Two rows of 20 to 28 posters keep that waste to about a
// band per screen, at a handful of requests per screen (see the commit).
//
// Each poster is made from the video's h400 still rendition (build.js; its
// h200 is what the grid showed before), scaled to its tile with one
// resample and surrounded by TILE_SKIRT pixels repeating its edge, as a
// preview clip is (videos.js encodePreviewClips), so the lossy coding and
// the GPU's filtering never mix two neighbours at a tile's edge. The sheet
// is encoded by vips as the renditions are (AVIF, 8-bit, 4:2:0), so the
// browser shows it in the same colours.
//
// Measured on h200 mosaics of real 480p video (3836x2080, 140 posters of
// 4:3), against the h800 rendition scaled to each tile: the per-file
// h200 41.7 dB PSNR, posters from the h400 42.1 dB, from the h200 40.1 dB
// (it is a pixel wider than the tile and must be resampled), the same
// detail, mean colour within 0.7 levels; effort 4 gave 43.0 dB for five
// times the CPU. A band of 23 to 28 posters (3836x416): 150 to 230 KB,
// 2.2 s at 2 lanes, 3.7 s of CPU, 69 MB at most in one vips process. A
// mosaic's 135 posters: 1.03 MB as files of their own, 0.94 MB as five
// bands.

import fsp from 'fs/promises';
import path from 'path';
import { lodPath } from './config.js';
import { publish } from './durable.js';
import { runStep } from './vips.js';
import { TILE_SKIRT, VIDEO_TEMP_MARK, clipSize } from './videos.js';

export const POSTER_TIERS = [200];
export const POSTER_BAND_ROWS = 2;
const POSTER_SOURCE_HEIGHT = 400;
const AVIF_QUALITY = 80, AVIF_EFFORT = 2;
export const POSTER_RULE = `p2:${POSTER_BAND_ROWS}rows:h${POSTER_SOURCE_HEIGHT}:q${AVIF_QUALITY}e${AVIF_EFFORT}:${TILE_SKIRT}`;

export const POSTER_SHEET_FILE_NAME = /^posters-h\d+-\d+-\d+\.avif$/;
export function posterSheetFileName(tierHeight, sheetIndex, bandIndex) { return `posters-h${tierHeight}-${sheetIndex}-${bandIndex}.avif`; }

// The still a video's poster is made from.
export function posterSourcePath(thumbDir, name) { return lodPath(thumbDir, name, POSTER_SOURCE_HEIGHT, 'avif'); }

// Make one poster sheet at outPath (published only when complete,
// durable.js). band: { width, y, height }, the mosaic's pixel rows it
// covers; members: [{ source, clipX, clipY, width, height }], the place in
// the mosaic of each tile's clip (its tile plus the skirt) and its
// picture's size. lanes: how many vips processes scale posters at once.
//
// vips is given only names chosen here in a work directory beside outPath
// (t0.raw ..., sheet.raw, sheet.avif), and the sources' absolute paths,
// which end in ".avif" (vips reads options only from a trailing [...]).
export async function makePosterSheet({ band, members, outPath, lanes }) {
  const workDir = outPath + VIDEO_TEMP_MARK + 'd';
  await fsp.rm(workDir, { recursive: true, force: true });
  await fsp.mkdir(workDir);
  try {
    await scalePosters(members, workDir, lanes);
    const pixels = Buffer.alloc(band.width * band.height * 3);   // black between tiles
    for (const [i, member] of members.entries()) {
      const tile = await readRawTile(path.join(workDir, `t${i}.raw`), member.width, member.height);
      drawTileWithSkirt(pixels, band.width, tile, member.clipX, member.clipY - band.y);
    }
    await fsp.writeFile(path.join(workDir, 'sheet.raw'), pixels);
    await runStep('vips', ['rawload', 'sheet.raw', `sheet.avif[Q=${AVIF_QUALITY},effort=${AVIF_EFFORT}]`,
      String(band.width), String(band.height), '3', '--format', 'uchar', '--interpretation', 'srgb'],
    path.join(workDir, 'sheet.avif'), { cwd: workDir });
    await publish(path.join(workDir, 'sheet.avif'), outPath);
  } finally {
    await fsp.rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}

// Each poster scaled to exactly its tile's size, as raw pixels (t<i>.raw).
async function scalePosters(members, workDir, lanes) {
  let next = 0;
  async function lane() {
    while (next < members.length) {
      const i = next++;
      const { source, width, height } = members[i];
      await runStep('vips', ['thumbnail', source, `t${i}.raw`, String(width), '--height', String(height), '--size', 'force'],
        path.join(workDir, `t${i}.raw`), { cwd: workDir });
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, lanes) }, lane));
}

// A raw tile of width x height pixels, as RGB. vips writes as many bands
// as the image has: 1 (grey), 3 (RGB) or 4 (RGB and alpha, which is
// dropped: the posters have none to show).
async function readRawTile(file, width, height) {
  const raw = await fsp.readFile(file);
  const bands = raw.length / (width * height);
  if (bands === 3) return { width, height, rgb: raw };
  if (bands !== 1 && bands !== 4) throw new Error(`a poster scaled to ${width}x${height} came out as ${raw.length} bytes`);
  const rgb = Buffer.alloc(width * height * 3);
  for (let p = 0; p < width * height; p++) {
    for (let c = 0; c < 3; c++) rgb[3 * p + c] = raw[bands * p + (bands === 1 ? 0 : c)];
  }
  return { width, height, rgb };
}

// Copy the tile into the sheet with its clip's top-left corner at left,
// top, then fill the skirt around it with the tile's own edge pixels: each
// row's first and last pixel repeated sideways, then the first and last of
// those rows repeated up and down (the corners get the corner pixels), as
// ffmpeg's fillborders smear does for the clips.
function drawTileWithSkirt(pixels, sheetWidth, tile, left, top) {
  const clip = clipSize(tile);
  const rowBytes = clip.width * 3;
  for (let y = 0; y < tile.height; y++) {
    const rowStart = ((top + TILE_SKIRT + y) * sheetWidth + left) * 3;
    tile.rgb.copy(pixels, rowStart + TILE_SKIRT * 3, y * tile.width * 3, (y + 1) * tile.width * 3);
    const first = rowStart + TILE_SKIRT * 3, last = rowStart + (TILE_SKIRT + tile.width - 1) * 3;
    for (let x = 0; x < TILE_SKIRT; x++) {
      pixels.copy(pixels, rowStart + x * 3, first, first + 3);
    }
    for (let x = TILE_SKIRT + tile.width; x < clip.width; x++) {
      pixels.copy(pixels, rowStart + x * 3, last, last + 3);
    }
  }
  const rowAt = y => ((top + y) * sheetWidth + left) * 3;
  const firstRow = rowAt(TILE_SKIRT), lastRow = rowAt(TILE_SKIRT + tile.height - 1);
  for (let y = 0; y < TILE_SKIRT; y++) pixels.copy(pixels, rowAt(y), firstRow, firstRow + rowBytes);
  for (let y = TILE_SKIRT + tile.height; y < clip.height; y++) pixels.copy(pixels, rowAt(y), lastRow, lastRow + rowBytes);
}
