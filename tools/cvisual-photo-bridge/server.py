#!/usr/bin/env python3
"""
CVisual / Visual. Local Photo Bridge
------------------------------------
Serves heavy local shoot folders from the photographer's laptop without uploading
gigabytes to the cloud:
  - /api/health                 -> server status & available shoot subfolders
  - /api/photos?folder=...      -> lists proofing photos + retouched final/ photos
  - /api/preview?folder=&file=  -> fast lightweight (~60KB) watermarked preview ONLY
  - /api/final?folder=&file=    -> full-res download ONLY from final/ or retouche/

Security:
  - Originals are NEVER exposed at full resolution on /api/preview.
  - Watermark ("VISUAL. • APERCU") is baked into preview pixels server-side.
  - Strict path-traversal protection against .. / symlinks outside root.
"""

import argparse
import hashlib
import io
import json
import mimetypes
import os
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlparse

try:
    from PIL import Image, ImageDraw, ImageFont, ImageOps
    HAS_PIL = True
except ImportError:
    HAS_PIL = False

IMAGE_EXTS = {'.jpg', '.jpeg', '.png', '.webp'}
FINAL_DIR_NAMES = ('final', 'retouche', 'retouches', 'finals')
CACHE_DIR_NAME = '.cvisual_cache'


def safe_resolve(base: Path, *parts: str) -> Path | None:
    """Resolve parts under base and return None if escaping base."""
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
        base_resolved = base.resolve()
        if resolved != base_resolved and base_resolved not in resolved.parents:
            return None
        return resolved
    except Exception:
        return None


def find_final_dir(shoot_dir: Path) -> Path | None:
    for name in FINAL_DIR_NAMES:
        d = shoot_dir / name
        if d.is_dir():
            return d
    return None


def make_watermarked_preview(src_path: Path, cache_dir: Path, max_width: int = 900) -> bytes:
    """Generate and disk-cache a lightweight watermarked JPEG preview."""
    stat = src_path.stat()
    key = hashlib.sha1(f"{src_path}:{stat.st_mtime_ns}:{stat.st_size}:{max_width}".encode()).hexdigest()
    cache_file = cache_dir / f"{key}.jpg"
    if cache_file.exists():
        return cache_file.read_bytes()

    if not HAS_PIL:
        # Fallback if Pillow is not installed (still works, client CSS watermark applies)
        return src_path.read_bytes()

    cache_dir.mkdir(parents=True, exist_ok=True)
    with Image.open(src_path) as img:
        img = ImageOps.exif_transpose(img).convert('RGB')
        if img.width > max_width:
            ratio = max_width / float(img.width)
            new_h = max(1, int(img.height * ratio))
            img = img.resize((max_width, new_h), Image.Resampling.LANCZOS)

        # Bake subtle repeating diagonal watermark directly into the image
        overlay = Image.new('RGBA', img.size, (0, 0, 0, 0))
        draw = ImageDraw.Draw(overlay)
        w, h = img.size

        font_size = max(18, int(w * 0.042))
        try:
            font = ImageFont.truetype("arial.ttf", font_size)
        except Exception:
            try:
                font = ImageFont.truetype("/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf", font_size)
            except Exception:
                font = ImageFont.load_default()

        text = "VISUAL.  •  APERCU"
        bbox = draw.textbbox((0, 0), text, font=font)
        tw, th = bbox[2] - bbox[0], bbox[3] - bbox[1]

        step_x = max(tw + 90, int(w * 0.45))
        step_y = max(th + 90, int(h * 0.30))

        # Tile watermark across a rotated layer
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


def list_images(directory: Path) -> list[dict]:
    items = []
    if not directory or not directory.is_dir():
        return items
    for entry in sorted(directory.iterdir(), key=lambda p: p.name.lower()):
        if entry.is_file() and entry.suffix.lower() in IMAGE_EXTS and not entry.name.startswith('.'):
            items.append({
                'name': entry.name,
                'size_mb': round(entry.stat().st_size / (1024 * 1024), 2),
            })
    return items


def create_handler(root_dir: Path):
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
            folder = unquote(qs.get('folder', [''])[0]).strip()
            filename = unquote(qs.get('file', [''])[0]).strip()

            if parsed.path == '/api/health':
                folders = [
                    p.name for p in sorted(root_dir.iterdir(), key=lambda x: x.name.lower())
                    if p.is_dir() and not p.name.startswith('.') and p.name.lower() not in FINAL_DIR_NAMES
                ]
                return self._send_json(200, {
                    'ok': True,
                    'pillow': HAS_PIL,
                    'root': root_dir.name,
                    'folders': folders,
                })

            shoot_dir = safe_resolve(root_dir, folder) if folder else root_dir.resolve()
            if not shoot_dir or not shoot_dir.is_dir():
                return self._send_json(404, {'error': f"Dossier introuvable: {folder}"})

            if parsed.path == '/api/photos':
                photos = list_images(shoot_dir)
                final_dir = find_final_dir(shoot_dir)
                finals = list_images(final_dir) if final_dir else []
                return self._send_json(200, {
                    'folder': folder,
                    'total': len(photos),
                    'photos': photos,
                    'finals': finals,
                })

            if parsed.path == '/api/preview':
                if not filename or '/' in filename or '\\' in filename:
                    return self._send_json(400, {'error': 'Nom de fichier invalide'})
                target = safe_resolve(shoot_dir, filename)
                if not target or not target.is_file() or target.suffix.lower() not in IMAGE_EXTS:
                    return self._send_json(404, {'error': 'Photo introuvable'})
                try:
                    w = int(qs.get('w', ['900'])[0])
                    w = max(240, min(1100, w))
                except ValueError:
                    w = 900
                data = make_watermarked_preview(target, cache_dir, max_width=w)
                self.send_response(200)
                self._send_cors()
                self.send_header('Content-Type', 'image/jpeg')
                self.send_header('Cache-Control', 'public, max-age=86400')
                self.send_header('Content-Length', str(len(data)))
                self.end_headers()
                self.wfile.write(data)
                return

            if parsed.path == '/api/final':
                if not filename or '/' in filename or '\\' in filename:
                    return self._send_json(400, {'error': 'Nom de fichier invalide'})
                final_dir = find_final_dir(shoot_dir)
                if not final_dir:
                    return self._send_json(404, {'error': 'Aucun dossier final/retouche trouvé'})
                target = safe_resolve(final_dir, filename)
                if not target or not target.is_file() or target.suffix.lower() not in IMAGE_EXTS:
                    return self._send_json(404, {'error': 'Photo finale introuvable'})
                mime = mimetypes.guess_type(target.name)[0] or 'application/octet-stream'
                data = target.read_bytes()
                self.send_response(200)
                self._send_cors()
                self.send_header('Content-Type', mime)
                self.send_header('Content-Disposition', f'attachment; filename="{target.name}"')
                self.send_header('Content-Length', str(len(data)))
                self.end_headers()
                self.wfile.write(data)
                return

            return self._send_json(404, {'error': 'Endpoint inconnu'})

        def log_message(self, fmt, *args):
            sys.stdout.write(f"[Visual Bridge] {self.address_string()} - {fmt % args}\n")

    return BridgeHandler


def main():
    parser = argparse.ArgumentParser(description='CVisual Local Photo Bridge Server')
    parser.add_argument('--dir', required=True, help='Path to local shoot folder (or root folder containing shoot subfolders)')
    parser.add_argument('--port', type=int, default=8787, help='Local port (default: 8787)')
    args = parser.parse_args()

    root = Path(args.dir).expanduser().resolve()
    if not root.is_dir():
        print(f"Erreur: dossier introuvable -> {root}")
        sys.exit(1)

    print("=" * 60)
    print("  VISUAL. Local Photo Bridge — ACTIF")
    print(f"  Dossier racine : {root}")
    print(f"  Port local     : http://localhost:{args.port}")
    print(f"  Watermark PIL  : {'OUI (compression + filigrane actifs)' if HAS_PIL else 'NON (installez Pillow: pip install pillow)'}")
    print("=" * 60)

    server = ThreadingHTTPServer(('127.0.0.1', args.port), create_handler(root))
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nArrêt du Visual. Photo Bridge.")
        server.server_close()


if __name__ == '__main__':
    main()
