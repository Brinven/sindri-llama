// Display formatting the pages used to each retype.

// ISO timestamp -> "YYYY-MM-DD HH:MM:SS".
export function fmtTime(iso) {
  return (iso || '').replace('T', ' ').slice(0, 19);
}

// ISO timestamp -> "YYYY-MM-DD HH:MM" (the queue lists).
export function fmtTimeShort(iso) {
  return (iso || '').slice(0, 16).replace('T', ' ');
}

// Seconds -> "m:ss".
export function fmtMmSs(s) {
  const n = Math.max(0, Math.round(Number(s) || 0));
  return `${Math.floor(n / 60)}:${String(n % 60).padStart(2, '0')}`;
}

// Seconds -> "h:mm:ss".
export function fmtDur(s) {
  const n = Math.max(0, Math.round(Number(s) || 0));
  return `${Math.floor(n / 3600)}:${String(Math.floor((n % 3600) / 60)).padStart(2, '0')}:${String(n % 60).padStart(2, '0')}`;
}

// Whole seconds between two ISO timestamps, or null when either is missing
// or the difference is not a finite non-negative number.
export function secondsBetween(startIso, endIso) {
  if (!startIso || !endIso) return null;
  const s = Math.round((new Date(endIso) - new Date(startIso)) / 1000);
  return Number.isFinite(s) && s >= 0 ? s : null;
}

// Bytes -> "12.3 GB" / "512 MB".
export function fmtGb(bytes) {
  return `${(Number(bytes) / 1024 / 1024 / 1024).toFixed(1)} GB`;
}
export function fmtMb(bytes) {
  return `${Math.round(Number(bytes) / 1024 / 1024)} MB`;
}

// Bytes -> GB from one gigabyte up, MB below it (file sizes, free space).
export function fmtBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n >= 1024 ** 3) return fmtGb(n);
  return n >= 1024 ** 2 || n === 0 ? fmtMb(n) : `${Math.max(1, Math.round(n / 1024))} KB`;
}

// Free space beside the part of it Sindri will not write into (disk-utils.js
// floorFor), so the rule is read where the folder is, not first in a refusal.
export function fmtFree(freeBytes, floorBytes) {
  return `${fmtBytes(freeBytes)} free${floorBytes ? ` (Sindri leaves ${fmtBytes(floorBytes)} of it)` : ''}`;
}

// Bytes per second -> "12.3 MB/s".
export function fmtRate(bps) {
  return `${(Number(bps) / 1024 / 1024).toFixed(1)} MB/s`;
}

// Seconds remaining -> "about 4 min" / "about 1 h 20 min" / "under a minute".
export function fmtEta(seconds) {
  const s = Number(seconds);
  if (!Number.isFinite(s) || s < 0) return '';
  if (s < 60) return 'under a minute';
  const m = Math.round(s / 60);
  return m < 60 ? `about ${m} min` : `about ${Math.floor(m / 60)} h ${m % 60} min`;
}
