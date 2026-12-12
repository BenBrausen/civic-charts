// Turns full-length tracks in music/incoming/ into short, even-loudness clips for the auto-poster
// (it mixes them into YouTube Shorts; the site's own videos carry no music by design). Videos run 20 to 30 seconds, so each clip is 40 seconds cut from where the
// track is in full swing (after any quiet intro), loudness-matched to -14 LUFS.
//
//   node scripts/music-prep.mjs            writes music/clips/<name>.mp3 and music/clips/library.json
//   node scripts/music-prep.mjs --poster ../civic-charts-social/music
//                                          also copies clips into the poster's mood folders
//
// File names set the group: calm-01.mp3, pulse-02.mp3, build-01.mp3, serious-03.mp3 ...
// Needs ffmpeg and ffprobe.
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const IN = path.join(ROOT, 'music', 'incoming'), OUT = path.join(ROOT, 'music', 'clips');
const CLIP = 40, WIN = 1; // clip length and analysis window, seconds
// Group (from the file name) -> site music mood. The poster only knows build and chill.
const GROUPS = {
  calm: { mood: 'chill', poster: 'chill' }, pulse: { mood: 'energetic', poster: 'chill' }, build: { mood: 'build', poster: 'build' },
  serious: { mood: 'serious', poster: 'chill' }, hopeful: { mood: 'hopeful', poster: 'chill' }, city: { mood: 'city', poster: 'chill' },
  nature: { mood: 'nature', poster: 'chill' }, quirky: { mood: 'quirky', poster: 'chill' },
};
const run = (cmd, args) => execFileSync(cmd, args, { maxBuffer: 64 << 20, stdio: ['ignore', 'pipe', 'pipe'] }).toString();
const runErr = (cmd, args) => { const r = spawnSync(cmd, args, { maxBuffer: 64 << 20 }); return String(r.stderr || '') + String(r.stdout || ''); };

// Loudness (dB RMS) per second, from ffmpeg's astats.
function rmsSeries(file) {
  const r = (() => { try { return execFileSync('ffmpeg', ['-hide_banner', '-nostats', '-i', file, '-af', `aresample=44100,asetnsamples=${44100 * WIN},astats=metadata=1:reset=1,ametadata=print:key=lavfi.astats.Overall.RMS_level:file=-`, '-f', 'null', '-'], { stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 << 20 }).toString(); } catch (e) { return String(e.stdout || ''); } })();
  return [...r.matchAll(/RMS_level=(-?[\d.]+|-inf)/g)].map(m => (m[1] === '-inf' ? -90 : +m[1]));
}

// Where the clip starts: the first second after which the next 8 seconds all sit within 5 dB of
// the track's typical level (so the clip opens in full swing, not on a quiet intro).
function pickStart(rms, dur) {
  const sorted = rms.filter(v => v > -60).sort((a, b) => a - b), med = sorted[Math.floor(sorted.length / 2)] ?? -20;
  const last = Math.max(0, Math.floor(dur - CLIP - 3));
  for (let i = 0; i <= last; i++) if (rms.slice(i, i + 8).every(v => v >= med - 5)) return { start: i, med };
  return { start: Math.min(last, 8), med };
}

const posterDir = (() => { const i = process.argv.indexOf('--poster'); return i > 0 ? path.resolve(process.argv[i + 1]) : null; })();
await fs.mkdir(OUT, { recursive: true });
const files = (await fs.readdir(IN)).filter(f => /\.(mp3|wav|m4a|aac|ogg|flac)$/i.test(f)).sort();
const lib = [];
for (const f of files) {
  const id = f.replace(/\.[^.]+$/, '').toLowerCase().replace(/[^a-z0-9-]+/g, '-');
  const group = id.split('-')[0], g = GROUPS[group];
  if (!g) { console.warn(`skip ${f}: name should start with ${Object.keys(GROUPS).join(', ')}`); continue; }
  const src = path.join(IN, f);
  const dur = +run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', src]).trim();
  if (!(dur > 20)) { console.warn(`skip ${f}: only ${dur.toFixed(1)}s`); continue; }
  const rms = rmsSeries(src), { start, med } = pickStart(rms, dur);
  const len = Math.min(CLIP, dur - start - 0.5);
  const out = path.join(OUT, `${id}.mp3`);
  // Two-pass loudness match: measure, then apply exactly.
  const m = runErr('ffmpeg', ['-hide_banner', '-nostats', '-ss', String(start), '-t', len.toFixed(2), '-i', src, '-af', 'loudnorm=I=-14:TP=-1.5:LRA=11:print_format=json', '-f', 'null', '-']);
  const j = JSON.parse(m.slice(m.lastIndexOf('{'), m.lastIndexOf('}') + 1));
  run('ffmpeg', ['-v', 'error', '-y', '-ss', String(start), '-t', len.toFixed(2), '-i', src, '-af',
    `loudnorm=I=-14:TP=-1.5:LRA=11:measured_I=${j.input_i}:measured_TP=${j.input_tp}:measured_LRA=${j.input_lra}:measured_thresh=${j.input_thresh}:offset=${j.target_offset}:linear=true,afade=t=in:st=0:d=0.05`,
    '-ar', '44100', '-ac', '2', '-c:a', 'libmp3lame', '-b:a', '128k', out]);
  const kb = Math.round((await fs.stat(out)).size / 1024);
  lib.push({ id, group, mood: g.mood, file: `${id}.mp3`, dur: +len.toFixed(2) });
  console.log(`ok   ${id}: ${dur.toFixed(0)}s track, clip from ${start}s (typical ${med.toFixed(0)} dB), ${len.toFixed(0)}s, ${kb} KB`);
  if (posterDir) { const d = path.join(posterDir, g.poster); await fs.mkdir(d, { recursive: true }); await fs.copyFile(out, path.join(d, `${id}.mp3`)); }
}
await fs.writeFile(path.join(OUT, 'library.json'), JSON.stringify({ tracks: lib }, null, 1) + '\n');
console.log(`${lib.length} clips -> music/clips/library.json${posterDir ? ` (and ${posterDir})` : ''}`);
