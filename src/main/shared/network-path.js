// A path that is not a file on one of this PC's drives (3.5.3, review B7).
//
// Windows resolves a path rooted in two separators on another computer
// (`\\host\share\…`, in either slash or a mix: `//host/share/…`), or in its
// device namespace (`\\.\pipe\…`, `\\?\UNC\host\…`, `\\?\C:\…`). Asking
// whether such a file exists is enough to contact the host, with the signed-in
// user's credentials, or to open the device. So is opening `\??\…`, the NT
// spelling of `\\?\`, which starts with ONE separator (Windows opens
// `\??\C:\Windows\win.ini`; measured 2026-12-15 — Node itself turns that
// spelling into a path on the current drive, a launched llama-server would
// not). Only in backslashes: `/??/C:/…`, `\??/C:/…` and `/??\C:\…` are an
// invalid name to Windows (CreateFileW itself, error 123, on a file every PC
// has; measured the same day after an independent read asked), so they are
// not among these.
//
// The rule is on the spelling, and wider than what reaches the network today:
// `\\\host\share` and `// END` are refused too. A share mapped to a drive
// letter is a drive, and is not one of these.
//
// It is for strings that came out of someone else's file — a backup's
// settings file, a llama-swap config. A path the user typed into a profile is
// theirs: the profile editor and the pickers do not ask this.
//
//   isNetworkOrDevicePath(s)        true for such a string; surrounding
//                                   whitespace does not hide one (the readers
//                                   of a profile's args trim before they stat)
//   firstNetworkOrDevicePath(value) the first one among the strings of a JSON
//                                   value — arrays and objects walked, keys
//                                   not — or null. A flag written with its
//                                   value attached counts, and the value is
//                                   what comes back (see attachedValue)
//   networkPathInProfile(profile)   the first one a profile holds, in its args
//                                   or its unrecognized bucket (AD-1: any flag
//                                   may carry a path), or null. One walk for
//                                   the three that must agree: a backup
//                                   refuses a model for it (backup-files.js),
//                                   an import skips an entry for it
//                                   (llama-swap.js), and the profile editor
//                                   says so while the value is typed
//                                   (validation.js) — there the
//                                   profile is not refused anything, it is
//                                   told what a backup will not do

const isSeparator = (c) => c === '\\' || c === '/';

export function isNetworkOrDevicePath(s) {
  if (typeof s !== 'string') return false;
  const t = s.trim();
  return (isSeparator(t[0]) && isSeparator(t[1])) || t.startsWith('\\??\\');
}

// A flag written with its value attached keeps the path out of first place.
// The arg parser splits `--flag=value` for a flag the build knows; for one it
// does not know, the token stays whole in the unrecognized bucket
// (`--flag=\\host\share\x`); and a switch that was given a value leaves it
// there as `=value`. So what follows the first `=` of a string that begins
// with `-` or `=` is read as a value too. Sindri never stats such a token, and
// llama-server refuses `--flag=value` outright today (`error: invalid
// argument`, b13171, 2026-12-15) — this is for the day it stops refusing.
// Found by an independent read before 3.5.3.
function attachedValue(s) {
  const t = s.trim();
  if (t[0] !== '-' && t[0] !== '=') return null;
  const eq = t.indexOf('=');
  return eq < 0 ? null : t.slice(eq + 1);
}

// No recursion: the value comes from a file, and one nested a hundred
// thousand deep must get an answer, not a stack overflow thrown at whoever
// was listing the folder. JSON has no cycles, so the walk ends.
export function firstNetworkOrDevicePath(value) {
  const todo = [value];
  while (todo.length) {
    const v = todo.pop();
    if (typeof v === 'string') {
      if (isNetworkOrDevicePath(v)) return v;
      const attached = attachedValue(v);
      if (attached !== null && isNetworkOrDevicePath(attached)) return attached;
    } else if (v && typeof v === 'object') {
      const kids = Array.isArray(v) ? v : Object.values(v);
      for (let i = kids.length - 1; i >= 0; i--) todo.push(kids[i]);
    }
  }
  return null;
}

export function networkPathInProfile(profile) {
  return profile ? firstNetworkOrDevicePath([profile.args, profile.unrecognized]) : null;
}
