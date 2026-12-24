#!/usr/bin/env python3
"""
CVisual Local Photo Bridge
------------------------------------
Serves heavy local shoot folders from the photographer's laptop without uploading
gigabytes to the cloud:
  - /api/health                          -> server status & available shoot subfolders
  - /api/photos?code=...&folder=...      -> lists proofing photos + retouched final/ photos
  - /api/preview?code=...&folder=&file=  -> fast lightweight (~60KB) watermarked preview ONLY
  - /api/final?code=...&folder=&file=    -> full-res download ONLY when download_enabled=true

Security:
  - Pillow is REQUIRED; originals are NEVER served unwatermarked on /api/preview.
  - Strict containment check on root_dir and final/ directory (blocks symlink escapes).
  - Verifies gallery access_code, folder_name, and download_enabled against Supabase.
  - RFC 5987 UTF-8 Content-Disposition header supports Unicode filenames safely.
"""

import argparse
import hashlib
import io
import json
import mimetypes
import re
import sys
import time
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, quote, unquote, urlparse

try:
    from PIL import Image, ImageDraw, ImageFont, ImageOps
    HAS_PIL = True
except ImportError:
    HAS_PIL = False

try:
    import pillow_heif
    pillow_heif.register_heif_opener()
    HAS_HEIF = True
except ImportError:
    HAS_HEIF = False

try:
    import rawpy
    HAS_RAWPY = True
except ImportError:
    HAS_RAWPY = False

STANDARD_IMAGE_EXTS = {
    '.jpg', '.jpeg', '.jpe', '.jfif', '.png', '.webp',
    '.gif', '.bmp', '.tif', '.tiff',
}
if HAS_HEIF:
    STANDARD_IMAGE_EXTS |= {'.heic', '.heif', '.avif'}
elif HAS_PIL and '.avif' in Image.registered_extensions():
    STANDARD_IMAGE_EXTS.add('.avif')

RAW_EXTS = {
    '.raw', '.cr2', '.cr3', '.nef', '.nrw', '.arw', '.srf', '.sr2',
    '.dng', '.raf', '.orf', '.rw2', '.pef', '.srw', '.3fr', '.rwl',
    '.kdc', '.dcr', '.mrw', '.iiq', '.erf', '.mef', '.x3f',
}
IMAGE_EXTS = STANDARD_IMAGE_EXTS | RAW_EXTS
FINAL_DIR_NAMES = ('final', 'retouche', 'retouches', 'finals')
EXCLUDED_SUBDIR_NAMES = FINAL_DIR_NAMES + ('a_retoucher',)
CACHE_DIR_NAME = '.cvisual_cache'


def load_supabase_config() -> tuple[str, str]:
    """Auto-read SUPABASE_URL and SUPABASE_ANON_KEY from assets/js/supabase-config.js if present."""
    cfg = Path(__file__).resolve().parents[2] / 'assets' / 'js' / 'supabase-config.js'
    if not cfg.is_file():
        return '', ''
    txt = cfg.read_text(encoding='utf-8', errors='ignore')
    m_url = re.search(r"SUPABASE_URL\s*=\s*['\"]([^'\"]+)['\"]", txt)
    m_key = re.search(r"SUPABASE_ANON_KEY\s*=\s*['\"]([^'\"]+)['\"]", txt)
    return (m_url.group(1).rstrip('/') if m_url else ''), (m_key.group(1) if m_key else '')


class GalleryAuthorizer:
    """Verifies client access_code, folder_name, and download_enabled against Supabase (10s cache)."""

    def __init__(self, sb_url: str, sb_key: str, enabled: bool = True):
        self.sb_url = sb_url.rstrip('/')
        self.sb_key = sb_key
        self.enabled = enabled and bool(self.sb_url and self.sb_key)
        self._cache: dict[str, tuple[float, dict | None]] = {}
        self._folders_cache: tuple[float, set[str] | None] | None = None

    def claimed_folders(self) -> set[str] | None:
        """Return lowercased top-level folder names assigned to galleries (10s cache), or None on error."""
        if not self.enabled:
            return set()
        now = time.monotonic()
        if self._folders_cache and (now - self._folders_cache[0]) < 10.0:
            return self._folders_cache[1]
        q = urllib.parse.urlencode({
            'select': 'folder_name',
            'folder_name': 'not.is.null',
        })
        req = urllib.request.Request(
            f"{self.sb_url}/rest/v1/cvisual_photo_galleries?{q}",
            headers={
                'apikey': self.sb_key,
                'Authorization': f'Bearer {self.sb_key}',
                'Accept': 'application/json',
            },
        )
        try:
            with urllib.request.urlopen(req, timeout=8) as resp:
                rows = json.loads(resp.read().decode('utf-8'))
                claimed = set()
                for r in rows:
                    fn = (r.get('folder_name') or '').replace('\\', '/').strip('/').lower()
                    if fn:
                        claimed.add(fn.split('/')[0])
        except Exception:
            claimed = None
        self._folders_cache = (now, claimed)
        return claimed

    def lookup(self, code: str) -> dict | None:
        key = code.strip().upper()
        if not key:
            return None
        now = time.monotonic()
        cached = self._cache.get(key)
        if cached and (now - cached[0]) < 10.0:
            return cached[1]

        q = urllib.parse.urlencode({
            'select': 'access_code,folder_name,download_enabled,status',
            'access_code': f'ilike.{key}',
            'limit': '1',
        })
        req = urllib.request.Request(
            f"{self.sb_url}/rest/v1/cvisual_photo_galleries?{q}",
            headers={
                'apikey': self.sb_key,
                'Authorization': f'Bearer {self.sb_key}',
                'Accept': 'application/json',
            },
        )
        try:
            with urllib.request.urlopen(req, timeout=8) as resp:
                rows = json.loads(resp.read().decode('utf-8'))
                row = rows[0] if rows else None
        except Exception:
            row = None

        self._cache[key] = (now, row)
        return row


def is_within(base: Path, target: Path) -> bool:
    base_res = base.resolve()
    target_res = target.resolve()
    return target_res == base_res or base_res in target_res.parents


def safe_resolve(base: Path, *parts: str) -> Path | None:
    """Resolve parts under base and return None if escaping base (including via symlinks)."""
    try:
        candidate = base
        for p in parts:
            if not p:
                continue
            cleaned = p.replace('\\', '/').strip('/')
            if '..' in cleaned.split('/'):
                return None
            candidate = candidate / cleaned
        resolved = candidate.resolve()
        if not is_within(base, resolved):
            return None
        return resolved
    except Exception:
        return None


def find_final_dir(root_dir: Path, shoot_dir: Path) -> Path | None:
    """Find final/retouche directory inside shoot_dir and verify it cannot escape root_dir via symlink."""
    for name in FINAL_DIR_NAMES:
        d = shoot_dir / name
        if d.is_dir() and is_within(root_dir, d) and is_within(shoot_dir, d):
            return d.resolve()
    return None


def build_content_disposition(filename: str) -> str:
    """Build RFC 5987 Content-Disposition header safe for ASCII and Unicode filenames."""
    ascii_fallback = re.sub(r'[^A-Za-z0-9._-]', '_', filename)
    if not ascii_fallback:
        ascii_fallback = 'photo.jpg'
    utf8_encoded = quote(filename, safe='')
    return f"attachment; filename=\"{ascii_fallback}\"; filename*=UTF-8''{utf8_encoded}"


def extract_embedded_jpeg(src_path: Path) -> Image.Image | None:
    """Extract the largest embedded JPEG preview from a camera RAW file (CR2/CR3/NEF/ARW/DNG/RAF/ORF/RW2)."""
    try:
        data = src_path.read_bytes()
    except Exception:
        return None

    best_img = None
    best_pixels = 0
    pos = 0
    n = len(data)
    # Find JPEG SOI markers followed by valid marker byte (APP0/APP1/DQT/DHT/SOF)
    while pos < n:
        soi = data.find(b'\xff\xd8\xff', pos)
        if soi < 0:
            break
        # Locate next EOI marker after SOI; try candidates if embedded thumbnails exist
        search_from = soi + 3
        eoi = data.find(b'\xff\xd9', search_from)
        # Try up to 4 EOI positions in case EXIF inside the preview contains a smaller EOI
        for _ in range(4):
            if eoi < 0:
                break
            chunk = data[soi:eoi + 2]
            if len(chunk) >= 8192:
                try:
                    im = Image.open(io.BytesIO(chunk))
                    im.load()
                    pixels = im.width * im.height
                    if pixels > best_pixels:
                        best_pixels = pixels
                        best_img = im
                    # Stop expanding once we decoded a large preview (>= 1200px wide)
                    if im.width >= 1200:
                        break
                except Exception:
                    pass
            eoi = data.find(b'\xff\xd9', eoi + 2)
        pos = soi + 3

    return best_img


def open_image_for_preview(src_path: Path) -> Image.Image:
    """Open any standard image or camera RAW file into a Pillow Image for watermarking."""
    ext = src_path.suffix.lower()
    if ext in RAW_EXTS:
        if HAS_RAWPY:
            try:
                with rawpy.imread(str(src_path)) as raw:
                    try:
                        thumb = raw.extract_thumb()
                        if thumb.format == rawpy.ThumbFormat.JPEG:
                            im = Image.open(io.BytesIO(thumb.data))
                            im.load()
                            return im
                        if thumb.format == rawpy.ThumbFormat.BITMAP:
                            return Image.fromarray(thumb.data)
                    except Exception:
                        pass
                    rgb = raw.postprocess(half_size=True, use_camera_wb=True)
                    return Image.fromarray(rgb)
            except Exception:
                pass

        embedded = extract_embedded_jpeg(src_path)
        if embedded is not None:
            return embedded

    # Standard formats (JPG/PNG/WEBP/TIFF/BMP/GIF/HEIC/AVIF) and TIFF-based RAW fallback
    im = Image.open(src_path)
    im.load()
    return im


WATERMARK_TEXT = "CVISUAL  •  APERCU"


def make_watermarked_preview(src_path: Path, cache_dir: Path, max_width: int = 900) -> bytes:
    """Generate and disk-cache a lightweight watermarked JPEG preview. Requires Pillow."""
    if not HAS_PIL:
        raise RuntimeError('Pillow requis pour générer les aperçus avec filigrane.')

    stat = src_path.stat()
    key = hashlib.sha1(f"{src_path}:{stat.st_mtime_ns}:{stat.st_size}:{max_width}:{WATERMARK_TEXT}".encode()).hexdigest()
    cache_file = cache_dir / f"{key}.jpg"
    if cache_file.exists():
        return cache_file.read_bytes()

    cache_dir.mkdir(parents=True, exist_ok=True)
    img = open_image_for_preview(src_path)
    try:
        img = ImageOps.exif_transpose(img).convert('RGB')
        if img.width > max_width:
            ratio = max_width / float(img.width)
            new_h = max(1, int(img.height * ratio))
            img = img.resize((max_width, new_h), Image.Resampling.LANCZOS)

        w, h = img.size
        font_size = max(18, int(w * 0.042))
        try:
            font = ImageFont.truetype("arial.ttf", font_size)
        except Exception:
            try:
                font = ImageFont.truetype("/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf", font_size)
            except Exception:
                font = ImageFont.load_default()

        text = WATERMARK_TEXT
        tmp_draw = ImageDraw.Draw(Image.new('RGBA', (10, 10)))
        bbox = tmp_draw.textbbox((0, 0), text, font=font)
        tw, th = bbox[2] - bbox[0], bbox[3] - bbox[1]

        step_x = max(tw + 90, int(w * 0.45))
        step_y = max(th + 90, int(h * 0.30))

        tile = Image.new('RGBA', (w * 2, h * 2), (0, 0, 0, 0))
        tdraw = ImageDraw.Draw(tile)
        for y in range(0, h * 2, step_y):
            for x in range(0, w * 2, step_x):
                offset = (step_x // 2) if ((y // step_y) % 2 == 1) else 0
                tdraw.text((x + offset, y), text, font=font, fill=(255, 255, 255, 78))
                tdraw.text((x + offset + 1, y + 1), text, font=font, fill=(10, 10, 10, 48))

        rotated = tile.rotate(28, resample=Image.Resampling.BICUBIC)
        cx, cy = rotated.width // 2, rotated.height // 2
        crop = rotated.crop((cx - w // 2, cy - h // 2, cx - w // 2 + w, cy - h // 2 + h))

        watermarked = Image.alpha_composite(img.convert('RGBA'), crop).convert('RGB')
        buf = io.BytesIO()
        watermarked.save(buf, format='JPEG', quality=76, optimize=True, progressive=True)
        data = buf.getvalue()
        cache_file.write_bytes(data)
        return data
    finally:
        try:
            img.close()
        except Exception:
            pass


def list_images(
    directory: Path | None,
    root_dir: Path | None = None,
    recursive: bool = True,
    excluded_top_dirs: set[str] | None = None,
) -> list[dict]:
    items = []
    if not directory or not directory.is_dir():
        return items
    base_check = root_dir or directory
    blocked_top = excluded_top_dirs or set()

    def _walk(curr: Path, depth: int):
        try:
            entries = sorted(curr.iterdir(), key=lambda p: p.name.lower())
        except OSError:
            return
        for entry in entries:
            if entry.name.startswith('.'):
                continue
            if entry.is_dir():
                if not recursive:
                    continue
                low = entry.name.lower()
                if low in EXCLUDED_SUBDIR_NAMES:
                    continue
                if depth == 0 and low in blocked_top:
                    continue
                if is_within(base_check, entry) and is_within(directory, entry):
                    _walk(entry, depth + 1)
            elif entry.is_file() and entry.suffix.lower() in IMAGE_EXTS:
                if not is_within(base_check, entry):
                    continue
                try:
                    size_mb = round(entry.stat().st_size / (1024 * 1024), 2)
                except OSError:
                    size_mb = 0.0
                rel = entry.relative_to(directory).as_posix()
                items.append({
                    'name': rel,
                    'size_mb': size_mb,
                })

    _walk(directory, 0)
    return items


def create_handler(root_dir: Path, authorizer: GalleryAuthorizer, log_cb=None):
    cache_dir = root_dir / CACHE_DIR_NAME

    class BridgeHandler(BaseHTTPRequestHandler):
        def _send_cors(self):
            self.send_header('Access-Control-Allow-Origin', '*')
            self.send_header('Access-Control-Allow-Methods', 'GET, OPTIONS')
            self.send_header('Access-Control-Allow-Headers', 'Content-Type')

        def _send_json(self, code: int, payload: dict):
            body = json.dumps(payload, ensure_ascii=False).encode('utf-8')
            self.send_response(code)
            self._send_cors()
            self.send_header('Content-Type', 'application/json; charset=utf-8')
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_OPTIONS(self):
            self.send_response(204)
            self._send_cors()
            self.end_headers()

        def do_GET(self):
            parsed = urlparse(self.path)
            qs = parse_qs(parsed.query)
            code = unquote(qs.get('code', [''])[0]).strip()
            folder = unquote(qs.get('folder', [''])[0]).strip()
            filename = unquote(qs.get('file', [''])[0]).strip()

            if parsed.path == '/api/health':
                folders = [
                    p.name for p in sorted(root_dir.iterdir(), key=lambda x: x.name.lower())
                    if p.is_dir() and not p.name.startswith('.') and p.name.lower() not in EXCLUDED_SUBDIR_NAMES and is_within(root_dir, p)
                ]
                return self._send_json(200, {
                    'ok': True,
                    'pillow': HAS_PIL,
                    'auth': authorizer.enabled,
                    'root': root_dir.name,
                    'folders': folders,
                })

            # Enforce gallery code + folder scope when Supabase authorization is active
            gallery = None
            if authorizer.enabled:
                gallery = authorizer.lookup(code)
                if not gallery:
                    return self._send_json(403, {'error': "Code d'accès invalide ou non autorisé"})
                expected_folder = (gallery.get('folder_name') or '').strip()
                if folder != expected_folder:
                    return self._send_json(403, {'error': 'Accès refusé à ce dossier'})

            shoot_dir = safe_resolve(root_dir, folder) if folder else root_dir.resolve()
            if not shoot_dir or not shoot_dir.is_dir():
                return self._send_json(404, {'error': f"Dossier introuvable: {folder}"})

            if parsed.path == '/api/photos':
                if not folder and authorizer.enabled:
                    claimed = authorizer.claimed_folders()
                    if claimed is None:
                        photos = list_images(shoot_dir, root_dir=root_dir, recursive=False)
                    else:
                        photos = list_images(shoot_dir, root_dir=root_dir, recursive=True, excluded_top_dirs=claimed)
                else:
                    photos = list_images(shoot_dir, root_dir=root_dir, recursive=True)
                can_download = (not authorizer.enabled) or bool(gallery and gallery.get('download_enabled'))
                final_dir = find_final_dir(root_dir, shoot_dir) if can_download else None
                finals = list_images(final_dir, root_dir=root_dir, recursive=False) if final_dir else []
                return self._send_json(200, {
                    'folder': folder,
                    'total': len(photos),
                    'photos': photos,
                    'finals': finals,
                })

            if parsed.path == '/api/preview':
                if not filename or filename.startswith(('/', '\\')) or '..' in filename.replace('\\', '/').split('/'):
                    return self._send_json(400, {'error': 'Nom de fichier invalide'})
                target = safe_resolve(shoot_dir, filename)
                if not target or not target.is_file() or not is_within(root_dir, target) or target.suffix.lower() not in IMAGE_EXTS:
                    return self._send_json(404, {'error': 'Photo introuvable'})
                # Prevent serving files from final/ or A_Retoucher/ via /api/preview
                rel_parts = [p.lower() for p in target.relative_to(shoot_dir).parts[:-1]]
                if any(p in EXCLUDED_SUBDIR_NAMES or p.startswith('.') for p in rel_parts):
                    return self._send_json(403, {'error': 'Accès refusé'})
                # For root galleries (folder == ''), block subfolders claimed by other galleries
                if not folder and rel_parts and authorizer.enabled:
                    claimed = authorizer.claimed_folders()
                    if claimed is None or rel_parts[0] in claimed:
                        return self._send_json(403, {'error': 'Accès refusé à ce dossier'})
                try:
                    w = int(qs.get('w', ['900'])[0])
                    w = max(240, min(1100, w))
                except ValueError:
                    w = 900
                try:
                    data = make_watermarked_preview(target, cache_dir, max_width=w)
                except Exception as exc:
                    return self._send_json(415, {'error': f'Format photo non pris en charge: {exc}'})
                self.send_response(200)
                self._send_cors()
                self.send_header('Content-Type', 'image/jpeg')
                self.send_header('Cache-Control', 'public, max-age=86400')
                self.send_header('Content-Length', str(len(data)))
                self.end_headers()
                self.wfile.write(data)
                return

            if parsed.path == '/api/final':
                if authorizer.enabled and not (gallery and gallery.get('download_enabled')):
                    return self._send_json(403, {'error': 'Téléchargement verrouillé tant que les retouches ne sont pas terminées'})
                if not filename or '/' in filename or '\\' in filename:
                    return self._send_json(400, {'error': 'Nom de fichier invalide'})
                final_dir = find_final_dir(root_dir, shoot_dir)
                if not final_dir:
                    return self._send_json(404, {'error': 'Aucun dossier final/retouche trouvé'})
                target = safe_resolve(final_dir, filename)
                if not target or not target.is_file() or not is_within(root_dir, target) or target.suffix.lower() not in IMAGE_EXTS:
                    return self._send_json(404, {'error': 'Photo finale introuvable'})
                mime = mimetypes.guess_type(target.name)[0] or 'application/octet-stream'
                data = target.read_bytes()
                self.send_response(200)
                self._send_cors()
                self.send_header('Content-Type', mime)
                self.send_header('Content-Disposition', build_content_disposition(target.name))
                self.send_header('Content-Length', str(len(data)))
                self.end_headers()
                self.wfile.write(data)
                return

            return self._send_json(404, {'error': 'Endpoint inconnu'})

        def log_message(self, fmt, *args):
            msg = f"[CVisual Bridge] {self.address_string()} - {fmt % args}"
            if log_cb:
                try:
                    log_cb(msg)
                except Exception:
                    pass
            elif sys.stdout:
                try:
                    sys.stdout.write(msg + "\n")
                except Exception:
                    pass

    return BridgeHandler


def main():
    parser = argparse.ArgumentParser(description='CVisual Local Photo Bridge Server')
    parser.add_argument('--dir', required=True, help='Path to local shoot folder (or root folder containing shoot subfolders)')
    parser.add_argument('--port', type=int, default=8787, help='Local port (default: 8787)')
    parser.add_argument('--supabase-url', default='', help='Supabase project URL (auto-loaded from supabase-config.js)')
    parser.add_argument('--supabase-key', default='', help='Supabase anon key (auto-loaded from supabase-config.js)')
    parser.add_argument('--no-auth', action='store_true', help='Disable Supabase code verification (local testing only)')
    args = parser.parse_args()

    if not HAS_PIL:
        print("ERREUR: Pillow est requis pour protéger les photos avec filigrane.")
        print("Installez-le avec: pip install pillow")
        sys.exit(1)

    root = Path(args.dir).expanduser().resolve()
    if not root.is_dir():
        print(f"Erreur: dossier introuvable -> {root}")
        sys.exit(1)

    sb_url, sb_key = load_supabase_config()
    sb_url = args.supabase_url or sb_url
    sb_key = args.supabase_key or sb_key
    authorizer = GalleryAuthorizer(sb_url, sb_key, enabled=not args.no_auth)

    print("=" * 60)
    print("  CVisual Local Photo Bridge — ACTIF")
    print(f"  Dossier racine : {root}")
    print(f"  Port local     : http://localhost:{args.port}")
    print(f"  Watermark PIL  : ACTIF (compression + filigrane obligatoires)")
    print(f"  Vérif. Code    : {'ACTIF (Supabase)' if authorizer.enabled else 'DÉSACTIVÉ (mode test)'}")
    print("=" * 60)

    server = ThreadingHTTPServer(('127.0.0.1', args.port), create_handler(root, authorizer))
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nArrêt du CVisual Photo Bridge.")
        server.server_close()


if __name__ == '__main__':
    main()
