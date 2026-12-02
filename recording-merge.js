/**
 * Склейка записи звонка, разрезанной переводами.
 *
 * При переводе (blind/attended) запись исходного плеча обрывается в момент перевода,
 * а продолжение пишется отдельным файлом с другим uniqueid, но тем же linkedid.
 * Здесь собираются все ОТВЕЧЕННЫЕ части одного linkedid по времени и склеиваются в один mp3.
 * Неотвеченные плечи очереди (NO ANSWER / FAILED) в склейку не попадают.
 */
const path = require('path');
const fs = require('fs');
const { execFile } = require('child_process');

const RECORDINGS = path.resolve(process.env.RECORDINGS_PATH || '/var/spool/asterisk/monitor');
const CACHE_DIR = path.resolve(__dirname, 'cache', 'merged-recordings');
const CACHE_DAYS = 7;
const FFMPEG = process.env.FFMPEG_PATH || '/usr/bin/ffmpeg';

function recordingPath(recordingfile, calldate) {
  // Дата берётся из имени файла (…-YYYYMMDD-HHMMSS-…), иначе из calldate
  const m = /-(\d{4})(\d{2})(\d{2})-\d{6}-/.exec(recordingfile);
  let y, mo, d;
  if (m) {
    [, y, mo, d] = m;
  } else {
    const dt = new Date(calldate);
    y = String(dt.getFullYear());
    mo = String(dt.getMonth() + 1).padStart(2, '0');
    d = String(dt.getDate()).padStart(2, '0');
  }
  const p = path.join(RECORDINGS, y, mo, d, path.basename(recordingfile));
  return p.startsWith(RECORDINGS + path.sep) ? p : null;
}

/** Все отвеченные части звонка (по linkedid) в хронологическом порядке. */
async function listParts(execute, uniqueid) {
  const [rows] = await execute(
    'SELECT linkedid FROM asteriskcdrdb.cdr WHERE uniqueid = ? LIMIT 1', [uniqueid]);
  if (!rows || !rows.length || !rows[0].linkedid) return { linkedid: null, parts: [] };
  const linkedid = rows[0].linkedid;
  const [parts] = await execute(
    `SELECT recordingfile, MIN(calldate) AS calldate
       FROM asteriskcdrdb.cdr
      WHERE linkedid = ? AND recordingfile <> '' AND recordingfile IS NOT NULL
        AND disposition = 'ANSWERED' AND billsec > 0
      GROUP BY recordingfile
      ORDER BY MIN(calldate), MIN(sequence)`, [linkedid]);
  const out = [];
  for (const r of parts || []) {
    const p = recordingPath(r.recordingfile, r.calldate);
    if (p && fs.existsSync(p)) out.push({ file: r.recordingfile, path: p, calldate: r.calldate });
  }
  return { linkedid, parts: out };
}

function cleanupCache() {
  try {
    const limit = Date.now() - CACHE_DAYS * 86400 * 1000;
    for (const f of fs.readdirSync(CACHE_DIR)) {
      const p = path.join(CACHE_DIR, f);
      if (fs.statSync(p).mtimeMs < limit) fs.unlinkSync(p);
    }
  } catch (e) { /* кэш не критичен */ }
}

/** Путь к склеенному файлу (из кэша, если он свежее всех частей). */
function mergeParts(linkedid, parts) {
  return new Promise((resolve, reject) => {
    fs.mkdirSync(CACHE_DIR, { recursive: true });
    const safeId = String(linkedid).replace(/[^0-9.]/g, '');
    const out = path.join(CACHE_DIR, `${safeId}-${parts.length}.mp3`);
    const newest = Math.max(...parts.map((p) => fs.statSync(p.path).mtimeMs));
    if (fs.existsSync(out) && fs.statSync(out).mtimeMs >= newest) return resolve(out);

    const args = ['-nostdin', '-v', 'error', '-y'];
    parts.forEach((p) => args.push('-i', p.path));
    const norm = parts.map((_, i) => `[${i}:a]aformat=sample_rates=8000:channel_layouts=stereo[a${i}]`).join(';');
    const cat = parts.map((_, i) => `[a${i}]`).join('') + `concat=n=${parts.length}:v=0:a=1[out]`;
    const tmp = `${out}.${process.pid}.${Date.now()}.tmp.mp3`;
    args.push('-filter_complex', `${norm};${cat}`, '-map', '[out]', '-codec:a', 'libmp3lame', '-b:a', '32k', tmp);

    execFile(FFMPEG, args, { timeout: 120000 }, (err, _stdout, stderr) => {
      if (err) {
        try { fs.unlinkSync(tmp); } catch (e) { /* нет файла */ }
        return reject(new Error(`ffmpeg: ${(stderr || err.message).toString().slice(0, 300)}`));
      }
      fs.renameSync(tmp, out);
      cleanupCache();
      resolve(out);
    });
  });
}

module.exports = { listParts, mergeParts, recordingPath };
