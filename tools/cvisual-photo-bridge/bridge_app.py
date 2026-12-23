#!/usr/bin/env python3
"""
VISUAL. Photo Bridge — Application graphique 1-clic (Windows / Mac / Linux)
Aucune commande PowerShell, aucune fenetre noire, copie automatique du lien HTTPS.
"""

import json
import os
import re
import shutil
import subprocess
import sys
import threading
import time
import urllib.request
from http.server import ThreadingHTTPServer
from pathlib import Path

try:
    import tkinter as tk
    from tkinter import filedialog, messagebox
except ImportError:
    print("ERREUR: tkinter est requis pour l'interface graphique.")
    sys.exit(1)

SCRIPT_DIR = Path(__file__).resolve().parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

CONFIG_PATH = Path.home() / '.visual_photo_bridge.json'
CREATE_NO_WINDOW = 0x08000000 if os.name == 'nt' else 0

BG_DARK = '#0A0A0A'
BG_CARD = '#141414'
BG_INPUT = '#1E1E1E'
BORDER = '#2A2A2A'
GOLD = '#FBB03B'
GOLD_HOVER = '#F59E0B'
TEXT_MAIN = '#FFFFFF'
TEXT_MUTED = '#A1A1AA'
GREEN = '#22C55E'
RED = '#EF4444'


def load_saved_folder() -> str:
    try:
        if CONFIG_PATH.is_file():
            data = json.loads(CONFIG_PATH.read_text(encoding='utf-8'))
            folder = str(data.get('last_folder') or '')
            if folder and Path(folder).is_dir():
                return folder
    except Exception:
        pass
    return ''


def save_folder(folder: str) -> None:
    try:
        CONFIG_PATH.write_text(
            json.dumps({'last_folder': folder}, ensure_ascii=False, indent=2),
            encoding='utf-8',
        )
    except Exception:
        pass


def verify_health(url: str, timeout: float = 10.0) -> tuple[bool, str]:
    target = url.rstrip('/') + '/api/health'
    try:
        req = urllib.request.Request(target, headers={'User-Agent': 'VisualBridge/1.0'})
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            if resp.status == 200:
                body = json.loads(resp.read().decode('utf-8', errors='replace'))
                if body.get('ok'):
                    return True, ''
                return False, 'Reponse invalide'
            return False, f'HTTP {resp.status}'
    except Exception as exc:
        return False, str(exc)


def ensure_pillow(status_cb) -> bool:
    try:
        import PIL  # noqa: F401
        return True
    except ImportError:
        status_cb('Installation de Pillow (filigrane)...')
        try:
            subprocess.check_call(
                [sys.executable, '-m', 'pip', 'install', '--quiet', 'pillow'],
                creationflags=CREATE_NO_WINDOW,
            )
            import PIL  # noqa: F401
            return True
        except Exception:
            return False


class VisualBridgeApp:
    def __init__(self, root: tk.Tk):
        self.root = root
        self.root.title('VISUAL. — Pont Photo Local')
        self.root.geometry('540x430')
        self.root.resizable(False, False)
        self.root.configure(bg=BG_DARK)

        self.folder_var = tk.StringVar(value=load_saved_folder())
        self.url_var = tk.StringVar(value='')
        self.status_var = tk.StringVar(value='Prêt — choisissez un dossier puis cliquez sur Démarrer.')

        self.http_server = None
        self.tunnel_proc = None
        self.running = False
        self._session_id = 0
        self._lock = threading.Lock()
        self.stop_event = threading.Event()

        self._build_ui()
        self.root.protocol('WM_DELETE_WINDOW', self._on_close)

    def _build_ui(self):
        # Header
        header = tk.Frame(self.root, bg=BG_DARK, pady=18, padx=24)
        header.pack(fill='x')

        title_row = tk.Frame(header, bg=BG_DARK)
        title_row.pack(fill='x')
        tk.Label(
            title_row,
            text='VISUAL',
            font=('Segoe UI', 20, 'bold'),
            fg=TEXT_MAIN,
            bg=BG_DARK,
        ).pack(side='left')
        tk.Label(
            title_row,
            text='.',
            font=('Segoe UI', 22, 'bold'),
            fg=GOLD,
            bg=BG_DARK,
        ).pack(side='left')

        self.badge = tk.Label(
            title_row,
            text='● HORS LIGNE',
            font=('Segoe UI', 9, 'bold'),
            fg=TEXT_MUTED,
            bg='#1F1F1F',
            padx=10,
            pady=4,
        )
        self.badge.pack(side='right')

        tk.Label(
            header,
            text='Pont Photo Local — Partage sécurisé avec filigrane (0 espace serveur)',
            font=('Segoe UI', 9),
            fg=TEXT_MUTED,
            bg=BG_DARK,
        ).pack(anchor='w', pady=(2, 0))

        # Step 1: Folder card
        card1 = tk.Frame(self.root, bg=BG_CARD, highlightbackground=BORDER, highlightthickness=1, padx=16, pady=14)
        card1.pack(fill='x', padx=24, pady=(0, 12))

        tk.Label(
            card1,
            text='1. DOSSIER PHOTOS DU SHOOT',
            font=('Segoe UI', 8, 'bold'),
            fg=GOLD,
            bg=BG_CARD,
        ).pack(anchor='w')

        row1 = tk.Frame(card1, bg=BG_CARD)
        row1.pack(fill='x', pady=(8, 0))

        self.folder_entry = tk.Entry(
            row1,
            textvariable=self.folder_var,
            font=('Segoe UI', 10),
            bg=BG_INPUT,
            fg=TEXT_MAIN,
            insertbackground=GOLD,
            relief='flat',
            state='readonly',
            readonlybackground=BG_INPUT,
        )
        self.folder_entry.pack(side='left', fill='x', expand=True, ipady=7, padx=(0, 8))

        self.pick_btn = tk.Button(
            row1,
            text='Choisir...',
            command=self._pick_folder,
            font=('Segoe UI', 9, 'bold'),
            bg='#262626',
            fg=TEXT_MAIN,
            activebackground='#333333',
            activeforeground=TEXT_MAIN,
            relief='flat',
            cursor='hand2',
            padx=14,
            pady=6,
        )
        self.pick_btn.pack(side='right')

        # Step 2: Start / Stop button
        self.action_btn = tk.Button(
            self.root,
            text='Démarrer le partage',
            command=self._toggle_bridge,
            font=('Segoe UI', 11, 'bold'),
            bg=GOLD,
            fg='#0A0A0A',
            activebackground=GOLD_HOVER,
            activeforeground='#0A0A0A',
            relief='flat',
            cursor='hand2',
            pady=11,
        )
        self.action_btn.pack(fill='x', padx=24, pady=(0, 12))

        # Step 3: Live URL card
        card2 = tk.Frame(self.root, bg=BG_CARD, highlightbackground=BORDER, highlightthickness=1, padx=16, pady=14)
        card2.pack(fill='x', padx=24, pady=(0, 12))

        tk.Label(
            card2,
            text='2. LIEN À COLLER DANS ADMIN → SÉLECTION PHOTOS',
            font=('Segoe UI', 8, 'bold'),
            fg=GOLD,
            bg=BG_CARD,
        ).pack(anchor='w')

        row2 = tk.Frame(card2, bg=BG_CARD)
        row2.pack(fill='x', pady=(8, 0))

        self.url_entry = tk.Entry(
            row2,
            textvariable=self.url_var,
            font=('Consolas', 10),
            bg=BG_INPUT,
            fg=GREEN,
            relief='flat',
            state='readonly',
            readonlybackground=BG_INPUT,
        )
        self.url_entry.pack(side='left', fill='x', expand=True, ipady=7, padx=(0, 8))

        self.copy_btn = tk.Button(
            row2,
            text='Copier le lien',
            command=self._copy_url,
            font=('Segoe UI', 9, 'bold'),
            bg='#262626',
            fg=TEXT_MAIN,
            activebackground='#333333',
            activeforeground=TEXT_MAIN,
            relief='flat',
            cursor='hand2',
            padx=14,
            pady=6,
            state='disabled',
        )
        self.copy_btn.pack(side='right')

        # Status bar
        self.status_lbl = tk.Label(
            self.root,
            textvariable=self.status_var,
            font=('Segoe UI', 9),
            fg=TEXT_MUTED,
            bg=BG_DARK,
            wraplength=490,
            justify='left',
        )
        self.status_lbl.pack(fill='x', padx=24, pady=(2, 10))

    def _ui(self, fn):
        try:
            self.root.after(0, fn)
        except Exception:
            pass

    def _set_status(self, text: str, color: str = TEXT_MUTED):
        def _apply():
            self.status_var.set(text)
            self.status_lbl.configure(fg=color)
        self._ui(_apply)

    def _set_badge(self, text: str, fg: str):
        self._ui(lambda: self.badge.configure(text=text, fg=fg))

    def _pick_folder(self):
        if self.running:
            return
        initial = self.folder_var.get() or str(Path.home())
        selected = filedialog.askdirectory(
            title='Choisissez le dossier contenant les photos du shoot',
            initialdir=initial,
        )
        if selected:
            self.folder_var.set(selected)
            save_folder(selected)
            self._set_status(f'Dossier prêt : {selected}')

    def _copy_url(self):
        url = self.url_var.get().strip()
        if not url:
            return
        self.root.clipboard_clear()
        self.root.clipboard_append(url)
        self.root.update()
        self._set_status('Lien copié ! Faites Ctrl+V dans Admin → Sélection Photos → Lien Bridge Laptop.', GREEN)

    def _toggle_bridge(self):
        if self.running:
            self._stop_bridge()
        else:
            self._start_bridge()

    def _start_bridge(self):
        folder = self.folder_var.get().strip()
        if not folder or not Path(folder).is_dir():
            self._pick_folder()
            folder = self.folder_var.get().strip()
            if not folder or not Path(folder).is_dir():
                messagebox.showwarning('Dossier requis', 'Veuillez choisir le dossier contenant vos photos.')
                return

        with self._lock:
            self._session_id += 1
            session_id = self._session_id
            stop_event = threading.Event()
            self.stop_event = stop_event
        self.running = True
        self.url_var.set('')
        self.copy_btn.configure(state='disabled')
        self.pick_btn.configure(state='disabled')
        self.action_btn.configure(text='Arrêter le partage', bg='#DC2626', fg=TEXT_MAIN, activebackground='#B91C1C')
        self._set_badge('● CONNEXION...', GOLD)
        self._set_status('Démarrage du serveur local sécurisé...', GOLD)

        threading.Thread(
            target=self._run_worker,
            args=(Path(folder).resolve(), session_id, stop_event),
            daemon=True,
        ).start()

    def _is_active_session(self, session_id: int, stop_event: threading.Event) -> bool:
        with self._lock:
            return session_id == self._session_id and not stop_event.is_set()

    def _run_worker(self, root_dir: Path, session_id: int, stop_event: threading.Event):
        if not ensure_pillow(lambda m: self._set_status(m, GOLD) if self._is_active_session(session_id, stop_event) else None):
            self._fail('Pillow est requis pour protéger les photos avec filigrane (pip install pillow).', session_id, stop_event)
            return

        if not self._is_active_session(session_id, stop_event):
            return

        # Import bridge server module after Pillow is verified
        import importlib
        import server as bridge_server
        importlib.reload(bridge_server)

        if not bridge_server.HAS_PIL:
            self._fail('Pillow introuvable. Impossible de démarrer sans filigrane.', session_id, stop_event)
            return

        sb_url, sb_key = bridge_server.load_supabase_config()
        authorizer = bridge_server.GalleryAuthorizer(sb_url, sb_key, enabled=True)
        handler_cls = bridge_server.create_handler(root_dir, authorizer)

        # Bind 127.0.0.1:8787 (or free port if 8787 is already occupied)
        port = 8787
        try:
            srv = ThreadingHTTPServer(('127.0.0.1', port), handler_cls)
        except OSError:
            srv = ThreadingHTTPServer(('127.0.0.1', 0), handler_cls)
            port = srv.server_address[1]

        with self._lock:
            if session_id != self._session_id or stop_event.is_set():
                srv.server_close()
                return
            self.http_server = srv
        threading.Thread(target=srv.serve_forever, daemon=True).start()

        # Verify local server responds before opening tunnel
        ok_local, err_local = verify_health(f'http://127.0.0.1:{port}', timeout=5.0)
        if not ok_local:
            self._fail(f'Le serveur local ne répond pas ({err_local}).', session_id, stop_event)
            return

        # Try tunnels in order and self-verify each one before displaying it
        candidates = []
        known_hosts = SCRIPT_DIR / 'localhost_run_known_hosts'
        if shutil.which('ssh') and known_hosts.is_file():
            known_hosts_arg = str(known_hosts).replace('%', '%%')
            candidates.append((
                'localhost.run',
                [
                    'ssh', '-T',
                    '-o', 'StrictHostKeyChecking=yes',
                    '-o', f'UserKnownHostsFile="{known_hosts_arg}"',
                    '-o', 'GlobalKnownHostsFile=none',
                    '-o', 'ServerAliveInterval=30',
                    '-o', 'ExitOnForwardFailure=yes',
                    '-R', f'80:127.0.0.1:{port}',
                    'nokey@localhost.run',
                ],
                re.compile(r'https://[a-z0-9.-]+\.lhr\.life'),
            ))
        if shutil.which('cloudflared'):
            candidates.append((
                'Cloudflare Tunnel',
                ['cloudflared', 'tunnel', '--url', f'http://127.0.0.1:{port}'],
                re.compile(r'https://[a-z0-9-]+\.trycloudflare\.com'),
            ))

        if not candidates:
            self._fail("Aucun outil tunnel trouvé (ssh ou cloudflared requis).", session_id, stop_event)
            return

        last_err = ''
        for name, cmd, pattern in candidates:
            if not self._is_active_session(session_id, stop_event):
                return
            self._set_status(f'Ouverture du tunnel HTTPS ({name})...', GOLD)
            url, proc, err = self._launch_and_verify_tunnel(cmd, pattern, session_id, stop_event)
            if url and proc:
                if not self._is_active_session(session_id, stop_event):
                    self._kill_proc(proc)
                    return
                self._on_tunnel_ready(url, session_id, stop_event)
                # Keep monitoring process until stopped
                proc.wait()
                if self._is_active_session(session_id, stop_event):
                    self._fail(f'Le tunnel {name} a été interrompu. Cliquez sur Démarrer pour reconnecter.', session_id, stop_event)
                return
            last_err = f'{name}: {err}'

        self._fail(f'Impossible de créer un tunnel HTTPS actif ({last_err}). Vérifiez votre connexion Internet.', session_id, stop_event)

    def _launch_and_verify_tunnel(self, cmd: list[str], pattern: re.Pattern, session_id: int, stop_event: threading.Event):
        try:
            proc = subprocess.Popen(
                cmd,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                text=True,
                encoding='utf-8',
                errors='replace',
                creationflags=CREATE_NO_WINDOW,
            )
        except Exception as exc:
            return None, None, str(exc)

        with self._lock:
            if session_id != self._session_id or stop_event.is_set():
                self._kill_proc(proc)
                return None, None, 'annulé'
            self.tunnel_proc = proc

        found_url = None
        url_event = threading.Event()

        def _reader():
            nonlocal found_url
            assert proc.stdout is not None
            for line in proc.stdout:
                if stop_event.is_set():
                    break
                if not found_url:
                    m = pattern.search(line)
                    if m:
                        found_url = m.group(0)
                        url_event.set()

        threading.Thread(target=_reader, daemon=True).start()

        # Poll url_event in short intervals so Stop/Close aborts immediately
        deadline = time.monotonic() + 18.0
        while not url_event.is_set() and time.monotonic() < deadline:
            if not self._is_active_session(session_id, stop_event):
                self._kill_proc(proc)
                return None, None, 'annulé'
            if proc.poll() is not None:
                break
            url_event.wait(timeout=0.25)

        if not found_url:
            self._kill_proc(proc)
            return None, None, 'délai dépassé pour obtenir un lien'

        # Self-verify that the public HTTPS tunnel actually reaches /api/health
        if self._is_active_session(session_id, stop_event):
            self._set_status(f'Vérification du lien {found_url} ...', GOLD)
        err = ''
        for _ in range(4):
            if not self._is_active_session(session_id, stop_event):
                self._kill_proc(proc)
                return None, None, 'annulé'
            ok, err = verify_health(found_url, timeout=8.0)
            if ok:
                return found_url, proc, ''
            if stop_event.wait(timeout=2.0):
                self._kill_proc(proc)
                return None, None, 'annulé'

        self._kill_proc(proc)
        return None, None, f'le lien ne répond pas ({err})'

    def _on_tunnel_ready(self, url: str, session_id: int, stop_event: threading.Event):
        def _apply():
            if not self._is_active_session(session_id, stop_event):
                return
            self.url_var.set(url)
            self.copy_btn.configure(state='normal', bg=GOLD, fg='#0A0A0A', activebackground=GOLD_HOVER)
            self.badge.configure(text='● EN LIGNE', fg=GREEN)
            self.root.clipboard_clear()
            self.root.clipboard_append(url)
            self.root.update()
            self.status_var.set(
                'Lien vérifié et COPIÉ automatiquement ! Collez-le (Ctrl+V) dans Admin → Sélection Photos, et laissez cette fenêtre ouverte.'
            )
            self.status_lbl.configure(fg=GREEN)
        self._ui(_apply)

    def _fail(self, message: str, session_id: int, stop_event: threading.Event):
        if not self._is_active_session(session_id, stop_event):
            return
        self._cleanup_runtime()
        def _apply():
            if not self._is_active_session(session_id, stop_event):
                return
            self.running = False
            self.pick_btn.configure(state='normal')
            self.copy_btn.configure(state='disabled', bg='#262626', fg=TEXT_MAIN)
            self.action_btn.configure(text='Démarrer le partage', bg=GOLD, fg='#0A0A0A', activebackground=GOLD_HOVER)
            self.badge.configure(text='● ERREUR', fg=RED)
            self.status_var.set(message)
            self.status_lbl.configure(fg=RED)
        self._ui(_apply)

    def _stop_bridge(self):
        with self._lock:
            self._session_id += 1
            self.stop_event.set()
        self._cleanup_runtime()
        self.running = False
        self.url_var.set('')
        self.pick_btn.configure(state='normal')
        self.copy_btn.configure(state='disabled', bg='#262626', fg=TEXT_MAIN)
        self.action_btn.configure(text='Démarrer le partage', bg=GOLD, fg='#0A0A0A', activebackground=GOLD_HOVER)
        self._set_badge('● HORS LIGNE', TEXT_MUTED)
        self._set_status('Partage arrêté. Vous pouvez fermer cette fenêtre ou redémarrer quand vous voulez.')

    @staticmethod
    def _kill_proc(proc):
        if proc and proc.poll() is None:
            try:
                proc.terminate()
                proc.wait(timeout=3)
            except Exception:
                try:
                    proc.kill()
                except Exception:
                    pass

    def _cleanup_runtime(self):
        with self._lock:
            proc = self.tunnel_proc
            self.tunnel_proc = None
            srv = self.http_server
            self.http_server = None
        self._kill_proc(proc)
        if srv:
            try:
                srv.shutdown()
                srv.server_close()
            except Exception:
                pass

    def _on_close(self):
        with self._lock:
            self._session_id += 1
            self.stop_event.set()
        self._cleanup_runtime()
        self.root.destroy()


def main():
    root = tk.Tk()
    VisualBridgeApp(root)
    root.mainloop()


if __name__ == '__main__':
    main()
