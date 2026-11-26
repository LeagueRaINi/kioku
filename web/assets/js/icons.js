// Stroke icons (24×24 grid, currentColor). Each icon is a list of shapes:
// a string is a path `d`; `c:cx,cy,r` is a circle; `f:cx,cy,r` a filled circle; `r:x,y,w,h,rx` is a rect.

const NS = 'http://www.w3.org/2000/svg';

const ICONS = {
  // Kioku mark: three connected nodes (a tiny synapse cluster), one lit.
  logo: ['c:7,7,2.5', 'c:17.5,9,2.5', 'f:10,18,3', 'M9.46 7.47 15.04 8.53', 'M7.66 9.41 9.21 15.1', 'M15.9 10.92 11.92 15.7'],
  folder: ['M3 7.5A2.5 2.5 0 0 1 5.5 5h3.6l2 2.2h7.4A2.5 2.5 0 0 1 21 9.7v7.8a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 17.5z'],
  'folder-open': ['M3 17V7.5A2.5 2.5 0 0 1 5.5 5h3.6l2 2.2h6.4A2.5 2.5 0 0 1 20 9.7v.8', 'M3.4 19.2 5.6 12a2 2 0 0 1 1.9-1.4H21a1 1 0 0 1 .95 1.3l-1.9 6.2A2 2 0 0 1 18.1 19.5H4.3a.9.9 0 0 1-.9-.3z'],
  'folder-plus': ['M3 7.5A2.5 2.5 0 0 1 5.5 5h3.6l2 2.2h7.4A2.5 2.5 0 0 1 21 9.7v7.8a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 17.5z', 'M12 10.5v6', 'M9 13.5h6'],
  'folder-up': ['M3 7.5A2.5 2.5 0 0 1 5.5 5h3.6l2 2.2h7.4A2.5 2.5 0 0 1 21 9.7v7.8a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 17.5z', 'M12 16.5v-6', 'm9.3 13 2.7-2.7 2.7 2.7'],
  'folder-move': ['M3 7.5A2.5 2.5 0 0 1 5.5 5h3.6l2 2.2h7.4A2.5 2.5 0 0 1 21 9.7v7.8a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 17.5z', 'M8.5 13.5h7', 'm13 11 2.5 2.5L13 16'],
  file: ['M14 3H7.5A2.5 2.5 0 0 0 5 5.5v13A2.5 2.5 0 0 0 7.5 21h9a2.5 2.5 0 0 0 2.5-2.5V8z', 'M14 3v5h5'],
  'file-text': ['M14 3H7.5A2.5 2.5 0 0 0 5 5.5v13A2.5 2.5 0 0 0 7.5 21h9a2.5 2.5 0 0 0 2.5-2.5V8z', 'M14 3v5h5', 'M9 13h6', 'M9 16.5h6', 'M9 9.5h2'],
  'file-code': ['M14 3H7.5A2.5 2.5 0 0 0 5 5.5v13A2.5 2.5 0 0 0 7.5 21h9a2.5 2.5 0 0 0 2.5-2.5V8z', 'M14 3v5h5', 'm10 12.5-2 2 2 2', 'm14 12.5 2 2-2 2'],
  'file-image': ['M14 3H7.5A2.5 2.5 0 0 0 5 5.5v13A2.5 2.5 0 0 0 7.5 21h9a2.5 2.5 0 0 0 2.5-2.5V8z', 'M14 3v5h5', 'c:10,12,1.5', 'm19 15.5-2.6-2.6a1.5 1.5 0 0 0-2.1 0L7 20.5'],
  'file-video': ['M14 3H7.5A2.5 2.5 0 0 0 5 5.5v13A2.5 2.5 0 0 0 7.5 21h9a2.5 2.5 0 0 0 2.5-2.5V8z', 'M14 3v5h5', 'M10 12v5l4.2-2.5z'],
  'file-audio': ['M14 3H7.5A2.5 2.5 0 0 0 5 5.5v13A2.5 2.5 0 0 0 7.5 21h9a2.5 2.5 0 0 0 2.5-2.5V8z', 'M14 3v5h5', 'M11 17.5V11.5l4-1v5.5', 'c:9.6,17.5,1.4', 'c:13.6,16,1.4'],
  'file-archive': ['M14 3H7.5A2.5 2.5 0 0 0 5 5.5v13A2.5 2.5 0 0 0 7.5 21h9a2.5 2.5 0 0 0 2.5-2.5V8z', 'M14 3v5h5', 'M10 4v2', 'M10 8v2', 'M10 12v2', 'r:8.8,15,2.4,3,0.6'],
  'file-pdf': ['M14 3H7.5A2.5 2.5 0 0 0 5 5.5v13A2.5 2.5 0 0 0 7.5 21h9a2.5 2.5 0 0 0 2.5-2.5V8z', 'M14 3v5h5', 'M8.5 17.5v-4h1.3a1.2 1.2 0 0 1 0 2.4H8.5', 'M12.5 17.5v-4h1a2 2 0 0 1 0 4z'],
  upload: ['M12 15V4', 'm7.5 8.5 4.5-4.5 4.5 4.5', 'M4 15v2.5A2.5 2.5 0 0 0 6.5 20h11a2.5 2.5 0 0 0 2.5-2.5V15'],
  download: ['M12 4v11', 'm7.5 10.5 4.5 4.5 4.5-4.5', 'M4 15v2.5A2.5 2.5 0 0 0 6.5 20h11a2.5 2.5 0 0 0 2.5-2.5V15'],
  cloud: ['M7 18.5h10.5a4 4 0 0 0 .7-7.94A6 6 0 0 0 6.6 9.1 4.75 4.75 0 0 0 7 18.5z'],
  'cloud-upload': ['M7 18.5h1.5', 'M15.5 18.5h2a4 4 0 0 0 .7-7.94A6 6 0 0 0 6.6 9.1 4.75 4.75 0 0 0 7 18.5', 'M12 20v-7.5', 'm9 15 3-3 3 3'],
  link: ['M10 14a4.5 4.5 0 0 0 6.4 0l3-3a4.5 4.5 0 0 0-6.4-6.4l-1 1', 'M14 10a4.5 4.5 0 0 0-6.4 0l-3 3a4.5 4.5 0 0 0 6.4 6.4l1-1'],
  share: ['c:18,5.5,2.5', 'c:6,12,2.5', 'c:18,18.5,2.5', 'm8.3 10.8 7.4-4.1', 'm8.3 13.2 7.4 4.1'],
  trash: ['M4 7h16', 'M9.5 7V5a1.5 1.5 0 0 1 1.5-1.5h2A1.5 1.5 0 0 1 14.5 5v2', 'M6 7l.9 11.6A2 2 0 0 0 8.9 20.5h6.2a2 2 0 0 0 2-1.9L18 7', 'M10 11v5.5', 'M14 11v5.5'],
  pencil: ['M4 20h4l10.5-10.5a2.83 2.83 0 0 0-4-4L4 16z', 'm13.5 6.5 4 4'],
  info: ['c:12,12,9', 'M12 11v5.5', 'M12 7.8v.2'],
  check: ['m5 12.5 4.5 4.5L19 7.5'],
  x: ['M6 6l12 12', 'M18 6 6 18'],
  plus: ['M12 5v14', 'M5 12h14'],
  minus: ['M5 12h14'],
  more: ['c:5.5,12,1.2', 'c:12,12,1.2', 'c:18.5,12,1.2'],
  'more-v': ['c:12,5.5,1.2', 'c:12,12,1.2', 'c:12,18.5,1.2'],
  search: ['c:11,11,6.5', 'm20 20-4.3-4.3'],
  grid: ['r:4,4,6.5,6.5,1.5', 'r:13.5,4,6.5,6.5,1.5', 'r:4,13.5,6.5,6.5,1.5', 'r:13.5,13.5,6.5,6.5,1.5'],
  list: ['M9 6h11', 'M9 12h11', 'M9 18h11', 'M4.5 6h.01', 'M4.5 12h.01', 'M4.5 18h.01'],
  'chevron-right': ['m9.5 6 6 6-6 6'],
  'chevron-left': ['m14.5 6-6 6 6 6'],
  'chevron-down': ['m6 9.5 6 6 6-6'],
  'chevron-up': ['m6 14.5 6-6 6 6'],
  'arrow-up': ['M12 19V5', 'm6 11 6-6 6 6'],
  'arrow-down': ['M12 5v14', 'm6 13 6 6 6-6'],
  'arrow-left': ['M19 12H5', 'm11 6-6 6 6 6'],
  sun: ['c:12,12,4', 'M12 2.5v2', 'M12 19.5v2', 'm5.3 5.3 1.4 1.4', 'm17.3 17.3 1.4 1.4', 'M2.5 12h2', 'M19.5 12h2', 'm5.3 18.7 1.4-1.4', 'm17.3 6.7 1.4-1.4'],
  moon: ['M20 14.5A8.5 8.5 0 1 1 9.5 4a6.8 6.8 0 0 0 10.5 10.5z'],
  logout: ['M14.5 4H18a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-3.5', 'M10 16.5 14.5 12 10 7.5', 'M14.5 12H4'],
  user: ['c:12,8,4', 'M4.5 20.5a7.5 7.5 0 0 1 15 0'],
  users: ['c:9,8,3.7', 'M2.5 20a6.5 6.5 0 0 1 13 0', 'M16 4.4a3.7 3.7 0 0 1 0 7.2', 'M18.5 14.2A6.5 6.5 0 0 1 21.5 20'],
  'user-check': ['c:9.5,8,4', 'M2.5 20.5a7 7 0 0 1 12.2-4.7', 'm15.5 18 2 2 4-4'],
  shield: ['M12 3 4.5 6v5.5c0 4.6 3.1 8.2 7.5 9.5 4.4-1.3 7.5-4.9 7.5-9.5V6z'],
  'shield-check': ['M12 3 4.5 6v5.5c0 4.6 3.1 8.2 7.5 9.5 4.4-1.3 7.5-4.9 7.5-9.5V6z', 'm8.8 12 2.2 2.2 4.3-4.4'],
  'shield-alert': ['M12 3 4.5 6v5.5c0 4.6 3.1 8.2 7.5 9.5 4.4-1.3 7.5-4.9 7.5-9.5V6z', 'M12 8.5v4', 'M12 15.6v.2'],
  settings: ['M4 6h9', 'M17 6h3', 'c:15,6,2', 'M4 12h2', 'M10 12h10', 'c:8,12,2', 'M4 18h7', 'M15 18h5', 'c:13,18,2'],
  dashboard: ['r:3.5,3.5,7,8,1.5', 'r:13.5,3.5,7,5,1.5', 'r:13.5,11.5,7,9,1.5', 'r:3.5,14.5,7,6,1.5'],
  'hard-drive': ['M3.5 13.5 6 5.6A2 2 0 0 1 7.9 4.2h8.2A2 2 0 0 1 18 5.6l2.5 7.9', 'r:3.5,13.5,17,6.5,2', 'M7.5 16.8h.01', 'M11 16.8h.01'],
  database: ['M4.5 6c0-1.66 3.36-3 7.5-3s7.5 1.34 7.5 3-3.36 3-7.5 3-7.5-1.34-7.5-3z', 'M4.5 6v12c0 1.66 3.36 3 7.5 3s7.5-1.34 7.5-3V6', 'M4.5 12c0 1.66 3.36 3 7.5 3s7.5-1.34 7.5-3'],
  copy: ['r:8.5,8.5,12,12,2.2', 'M15.5 8.5V5.7a2.2 2.2 0 0 0-2.2-2.2H5.7a2.2 2.2 0 0 0-2.2 2.2v7.6a2.2 2.2 0 0 0 2.2 2.2h2.8'],
  eye: ['M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z', 'c:12,12,3'],
  lock: ['r:4.5,10.5,15,10,2.2', 'M8 10.5V7.5a4 4 0 0 1 8 0v3'],
  unlock: ['r:4.5,10.5,15,10,2.2', 'M8 10.5V7.5a4 4 0 0 1 7.7-1.5'],
  key: ['c:8,15,4', 'm10.9 12.1 8.6-8.6', 'm16.5 6.5 2.5 2.5', 'm14 9 2 2'],
  refresh: ['M20 11.5A8 8 0 0 0 6.1 6.6L4 8.5', 'M4 4v4.5h4.5', 'M4 12.5a8 8 0 0 0 13.9 4.9l2.1-1.9', 'M20 20v-4.5h-4.5'],
  pause: ['r:6.5,5,3.5,14,1', 'r:14,5,3.5,14,1'],
  play: ['M7.5 5.2v13.6a.8.8 0 0 0 1.2.7l10.9-6.8a.8.8 0 0 0 0-1.4L8.7 4.5a.8.8 0 0 0-1.2.7z'],
  alert: ['M10.3 4.2 2.9 17a2 2 0 0 0 1.7 3h14.8a2 2 0 0 0 1.7-3L13.7 4.2a2 2 0 0 0-3.4 0z', 'M12 9.5v4', 'M12 16.8v.2'],
  'check-circle': ['c:12,12,9', 'm8.2 12.3 2.6 2.6 5-5.3'],
  'x-circle': ['c:12,12,9', 'm9 9 6 6', 'm15 9-6 6'],
  clock: ['c:12,12,9', 'M12 7v5l3.2 2'],
  calendar: ['r:3.5,5,17,15.5,2.2', 'M3.5 10h17', 'M8 3v4', 'M16 3v4'],
  'zoom-in': ['c:11,11,6.5', 'm20 20-4.3-4.3', 'M11 8.5v5', 'M8.5 11h5'],
  'zoom-out': ['c:11,11,6.5', 'm20 20-4.3-4.3', 'M8.5 11h5'],
  external: ['M14 4h6v6', 'M20 4l-9 9', 'M18 14v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4'],
  menu: ['M4 7h16', 'M4 12h16', 'M4 17h16'],
  home: ['M4 10.5 12 4l8 6.5V19a1.5 1.5 0 0 1-1.5 1.5h-4v-6h-5v6h-4A1.5 1.5 0 0 1 4 19z'],
  hash: ['M5 9h14', 'M5 15h14', 'M10 4 8 20', 'M16 4l-2 16'],
  activity: ['M3 12h4l2.5-6.5 5 13 2.5-6.5h4'],
  inbox: ['M3.5 13.5h4.5l1.5 2.5h5l1.5-2.5h4.5', 'M5.7 5.6 3.5 13.5V18a2 2 0 0 0 2 2h13a2 2 0 0 0 2-2v-4.5l-2.2-7.9A2 2 0 0 0 16.4 4.2H7.6a2 2 0 0 0-1.9 1.4z'],
  sparkle: ['M12 3.5 13.8 10 20.5 12l-6.7 2L12 20.5 10.2 14 3.5 12l6.7-2z'],
  'eye-off': ['M3 3l18 18', 'M10.6 5.6A9.6 9.6 0 0 1 12 5.5c6 0 9.5 6.5 9.5 6.5a17 17 0 0 1-2.7 3.4', 'M6.6 6.6A16.4 16.4 0 0 0 2.5 12S6 18.5 12 18.5a9 9 0 0 0 4.4-1.1', 'M9.9 9.9a3 3 0 0 0 4.2 4.2'],
  ban: ['c:12,12,9', 'm5.7 5.7 12.6 12.6'],
};

function shape(spec) {
  if (spec.startsWith('c:') || spec.startsWith('f:')) {
    const [cx, cy, r] = spec.slice(2).split(',');
    const c = document.createElementNS(NS, 'circle');
    c.setAttribute('cx', cx);
    c.setAttribute('cy', cy);
    c.setAttribute('r', r);
    // `f:` is a filled (lit) circle.
    if (spec[0] === 'f') c.setAttribute('fill', 'currentColor');
    return c;
  }
  if (spec.startsWith('r:')) {
    const [x, y, w, hgt, rx] = spec.slice(2).split(',');
    const r = document.createElementNS(NS, 'rect');
    r.setAttribute('x', x);
    r.setAttribute('y', y);
    r.setAttribute('width', w);
    r.setAttribute('height', hgt);
    if (rx) r.setAttribute('rx', rx);
    return r;
  }
  const p = document.createElementNS(NS, 'path');
  p.setAttribute('d', spec);
  return p;
}

/** Create an inline SVG icon. Decorative by default (aria-hidden). */
export function icon(name, { size = 16, className = '', label = '' } = {}) {
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.5');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('class', `icon ${className}`.trim());
  if (label) {
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', label);
  } else {
    svg.setAttribute('aria-hidden', 'true');
  }
  svg.setAttribute('focusable', 'false');
  for (const spec of ICONS[name] ?? ICONS.file) svg.appendChild(shape(spec));
  return svg;
}

/** Icon name for a file based on its MIME type and extension. */
export function fileIconName(mime = '', name = '') {
  if (mime.startsWith('image/')) return 'file-image';
  if (mime.startsWith('video/')) return 'file-video';
  if (mime.startsWith('audio/')) return 'file-audio';
  if (mime === 'application/pdf') return 'file-pdf';
  if (/(zip|x-tar|gzip|x-7z|x-rar|x-bzip|x-xz|zstd|compressed)/.test(mime)) return 'file-archive';
  const ext = name.includes('.') ? name.slice(name.lastIndexOf('.') + 1).toLowerCase() : '';
  if (/^(js|mjs|cjs|ts|tsx|jsx|rs|py|go|c|h|cpp|hpp|cc|cs|java|kt|swift|rb|php|sh|bash|zsh|ps1|lua|sql|html|htm|css|scss|json|toml|yaml|yml|xml|vue|svelte|zig|dart|r|pl|ex|exs|hs|ml|clj|scala)$/.test(ext)) return 'file-code';
  if (mime.startsWith('text/') || /^(md|txt|log|csv|ini|cfg|conf|rst)$/.test(ext)) return 'file-text';
  return 'file';
}

/** Short colored hue class for file kinds (used for icon tinting). */
export function fileKind(mime = '', name = '') {
  const n = fileIconName(mime, name);
  return n === 'file' ? 'other' : n.slice(5);
}
