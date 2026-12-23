#!/usr/bin/env python3
"""
CVisual Photo Bridge — Application graphique 1-clic (Windows / Mac / Linux)
- Aucune commande PowerShell, aucune fenetre noire
- Auto-reconnexion automatique du tunnel HTTPS + surveillance sante
- Auto-mise a jour automatique du lien bridge_url dans Supabase Admin (optionnel)
- Empeche la mise en veille Windows pendant le partage
"""

import ctypes
import json
import os
import re
import shutil
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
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
ES_CONTINUOUS = 0x80000000
ES_SYSTEM_REQUIRED = 0x00000001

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


def set_prevent_sleep(enable: bool) -> None:
    """Prevent Windows from entering sleep while the bridge is actively sharing."""
    if os.name != 'nt':
        return
    try:
        flags = (ES_CONTINUOUS | ES_SYSTEM_REQUIRED) if enable else ES_CONTINUOUS
        ctypes.windll.kernel32.SetThreadExecutionState(flags)
    except Exception:
        pass


def load_config() -> dict:
    try:
        if CONFIG_PATH.is_file():
            data = json.loads(CONFIG_PATH.read_text(encoding='utf-8'))
            if isinstance(data, dict):
                return data
    except Exception:
        pass
    return {}


def save_config(updates: dict) -> dict:
    cfg = load_config()
    cfg.update(updates)
    try:
        CONFIG_PATH.write_text(
            json.dumps(cfg, ensure_ascii=False, indent=2),
            encoding='utf-8',
        )
        if os.name != 'nt':
            os.chmod(CONFIG_PATH, 0o600)
    except Exception:
        pass
    return cfg


def load_saved_folder() -> str:
    folder = str(load_config().get('last_folder') or '')
    return folder if (folder and Path(folder).is_dir()) else ''


def load_supabase_config() -> tuple[str, str]:
    cfg = SCRIPT_DIR.parents[1] / 'assets' / 'js' / 'supabase-config.js'
    if not cfg.is_file():
        return '', ''
    txt = cfg.read_text(encoding='utf-8', errors='ignore')
    m_url = re.search(r"SUPABASE_URL\s*=\s*['\"]([^'\"]+)['\"]", txt)
    m_key = re.search(r"SUPABASE_ANON_KEY\s*=\s*['\"]([^'\"]+)['\"]", txt)
    return (m_url.group(1).rstrip('/') if m_url else ''), (m_key.group(1) if m_key else '')


def supabase_auth_password(sb_url: str, sb_key: str, email: str, password: str) -> tuple[dict | None, str]:
    """Authenticate an admin user via Supabase Auth and return tokens (never stores password)."""
    body = json.dumps({'email': email.strip(), 'password': password}).encode('utf-8')
    req = urllib.request.Request(
        f"{sb_url}/auth/v1/token?grant_type=password",
        data=body,
        method='POST',
        headers={
            'apikey': sb_key,
            'Content-Type': 'application/json',
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            return json.loads(resp.read().decode('utf-8')), ''
    except urllib.error.HTTPError as exc:
        try:
            err_body = json.loads(exc.read().decode('utf-8', errors='replace'))
            msg = err_body.get('error_description') or err_body.get('msg') or f'HTTP {exc.code}'
        except Exception:
            msg = f'HTTP {exc.code}'
        return None, msg
    except Exception as exc:
        return None, str(exc)


def supabase_refresh_session(sb_url: str, sb_key: str, refresh_token: str) -> tuple[dict | None, str]:
    body = json.dumps({'refresh_token': refresh_token}).encode('utf-8')
    req = urllib.request.Request(
        f"{sb_url}/auth/v1/token?grant_type=refresh_token",
        data=body,
        method='POST',
        headers={
            'apikey': sb_key,
            'Content-Type': 'application/json',
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            return json.loads(resp.read().decode('utf-8')), ''
    except Exception as exc:
        return None, str(exc)


def sync_bridge_url_to_supabase(
    sb_url: str,
    sb_key: str,
    bridge_url: str,
    code_filter: str = '',
) -> tuple[bool, str]:
    """Update bridge_url in cvisual_photo_galleries using the saved admin refresh token."""
    cfg = load_config()
    refresh_token = str(cfg.get('refresh_token') or '').strip()
    if not (sb_url and sb_key and refresh_token):
        return False, 'Non connecté'

    session, err = supabase_refresh_session(sb_url, sb_key, refresh_token)
    if not session or not session.get('access_token'):
        return False, f'Session expirée ({err})'

    # Rotate refresh_token immediately
    if session.get('refresh_token'):
        save_config({'refresh_token': session['refresh_token']})

    access_token = session['access_token']
    clean_code = code_filter.strip().upper()
    if not clean_code:
        return False, 'Code galerie requis pour auto-sync (ex: CVIS-4829)'
    query = urllib.parse.urlencode({'access_code': f'ilike.{clean_code}'})

    payload = json.dumps({
        'bridge_url': bridge_url.rstrip('/'),
        'updated_at': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()),
    }).encode('utf-8')

    req = urllib.request.Request(
        f"{sb_url}/rest/v1/cvisual_photo_galleries?{query}",
        data=payload,
        method='PATCH',
        headers={
            'apikey': sb_key,
            'Authorization': f'Bearer {access_token}',
            'Content-Type': 'application/json',
            'Prefer': 'return=representation',
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            rows = json.loads(resp.read().decode('utf-8') or '[]')
            count = len(rows) if isinstance(rows, list) else 0
            if count == 0:
                return False, f'Aucune galerie trouvée pour le code {clean_code}'
            return True, f'{count} galerie(s) mise(s) à jour'
    except Exception as exc:
        return False, str(exc)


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
        self.root.title('CVisual — Pont Photo Local')
        self.root.geometry('560x585')
        self.root.resizable(False, False)
        self.root.configure(bg=BG_DARK)

        cfg = load_config()
        self.sb_url, self.sb_key = load_supabase_config()
        self.folder_var = tk.StringVar(value=load_saved_folder())
        self.url_var = tk.StringVar(value='')
        self.code_var = tk.StringVar(value=str(cfg.get('code_filter') or ''))
        self.email_var = tk.StringVar(value=str(cfg.get('admin_email') or ''))
        self.pass_var = tk.StringVar(value='')
        self.sync_status_var = tk.StringVar(
            value=(
                f"Auto-sync connecté ({cfg.get('admin_email')})"
                if cfg.get('refresh_token')
                else 'Optionnel : connectez votre compte Admin pour mettre à jour le lien automatiquement.'
            )
        )
        self.status_var = tk.StringVar(value='Prêt — choisissez un dossier puis cliquez sur Démarrer.')

        self.http_server = None
        self.tunnel_proc = None
        self.running = False
        self._session_id = 0
        self._lock = threading.Lock()
        self._sync_lock = threading.Lock()
        self._live_url = ''
        self._session_code = ''
        self._synced_target = ('', '')
        self.stop_event = threading.Event()

        self._build_ui()
        self.root.protocol('WM_DELETE_WINDOW', self._on_close)

    def _build_ui(self):
        # Header
        header = tk.Frame(self.root, bg=BG_DARK, pady=14, padx=24)
        header.pack(fill='x')

        title_row = tk.Frame(header, bg=BG_DARK)
        title_row.pack(fill='x')
        tk.Label(title_row, text='CVISUAL', font=('Segoe UI', 20, 'bold'), fg=TEXT_MAIN, bg=BG_DARK).pack(side='left')
        tk.Label(title_row, text='.', font=('Segoe UI', 22, 'bold'), fg=GOLD, bg=BG_DARK).pack(side='left')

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
            text='Pont Photo Local — Auto-reconnexion + Filigrane + Anti-veille Windows',
            font=('Segoe UI', 9),
            fg=TEXT_MUTED,
            bg=BG_DARK,
        ).pack(anchor='w', pady=(2, 0))

        # Step 1: Folder card
        card1 = tk.Frame(self.root, bg=BG_CARD, highlightbackground=BORDER, highlightthickness=1, padx=16, pady=12)
        card1.pack(fill='x', padx=24, pady=(0, 10))

        tk.Label(card1, text='1. DOSSIER PHOTOS DU SHOOT', font=('Segoe UI', 8, 'bold'), fg=GOLD, bg=BG_CARD).pack(anchor='w')
        row1 = tk.Frame(card1, bg=BG_CARD)
        row1.pack(fill='x', pady=(6, 0))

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
        self.folder_entry.pack(side='left', fill='x', expand=True, ipady=6, padx=(0, 8))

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
            pady=5,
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
            pady=10,
        )
        self.action_btn.pack(fill='x', padx=24, pady=(0, 10))

        # Step 3: Live URL card
        card2 = tk.Frame(self.root, bg=BG_CARD, highlightbackground=BORDER, highlightthickness=1, padx=16, pady=12)
        card2.pack(fill='x', padx=24, pady=(0, 10))

        tk.Label(card2, text='2. LIEN ACTIF (COPIÉ AUTOMATIQUEMENT)', font=('Segoe UI', 8, 'bold'), fg=GOLD, bg=BG_CARD).pack(anchor='w')
        row2 = tk.Frame(card2, bg=BG_CARD)
        row2.pack(fill='x', pady=(6, 0))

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
        self.url_entry.pack(side='left', fill='x', expand=True, ipady=6, padx=(0, 8))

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
            pady=5,
            state='disabled',
        )
        self.copy_btn.pack(side='right')

        # Step 4: Admin Auto-Sync Card
        card3 = tk.Frame(self.root, bg=BG_CARD, highlightbackground=BORDER, highlightthickness=1, padx=16, pady=12)
        card3.pack(fill='x', padx=24, pady=(0, 10))

        tk.Label(
            card3,
            text='3. AUTO-SYNC ADMIN (NE PLUS JAMAIS COPIER LE LIEN)',
            font=('Segoe UI', 8, 'bold'),
            fg=GOLD,
            bg=BG_CARD,
        ).pack(anchor='w')

        row3a = tk.Frame(card3, bg=BG_CARD)
        row3a.pack(fill='x', pady=(6, 4))
        tk.Label(row3a, text='Email Admin', font=('Segoe UI', 8), fg=TEXT_MUTED, bg=BG_CARD, width=12, anchor='w').pack(side='left')
        tk.Entry(
            row3a, textvariable=self.email_var, font=('Segoe UI', 9), bg=BG_INPUT, fg=TEXT_MAIN,
            insertbackground=GOLD, relief='flat',
        ).pack(side='left', fill='x', expand=True, ipady=4, padx=(0, 8))
        tk.Label(row3a, text='Code galerie', font=('Segoe UI', 8), fg=TEXT_MUTED, bg=BG_CARD).pack(side='left', padx=(0, 4))
        self.code_entry = tk.Entry(
            row3a, textvariable=self.code_var, font=('Consolas', 9), bg=BG_INPUT, fg=GOLD,
            insertbackground=GOLD, relief='flat', width=11, disabledbackground=BG_INPUT, disabledforeground=TEXT_MUTED,
        )
        self.code_entry.pack(side='right', ipady=4)

        row3b = tk.Frame(card3, bg=BG_CARD)
        row3b.pack(fill='x', pady=(2, 4))
        tk.Label(row3b, text='Mot de passe', font=('Segoe UI', 8), fg=TEXT_MUTED, bg=BG_CARD, width=12, anchor='w').pack(side='left')
        tk.Entry(
            row3b, textvariable=self.pass_var, show='*', font=('Segoe UI', 9), bg=BG_INPUT, fg=TEXT_MAIN,
            insertbackground=GOLD, relief='flat',
        ).pack(side='left', fill='x', expand=True, ipady=4, padx=(0, 8))
        self.login_btn = tk.Button(
            row3b,
            text='Connecter Admin',
            command=self._connect_admin,
            font=('Segoe UI', 8, 'bold'),
            bg='#262626',
            fg=TEXT_MAIN,
            activebackground='#333333',
            activeforeground=TEXT_MAIN,
            relief='flat',
            cursor='hand2',
            padx=10,
            pady=4,
        )
        self.login_btn.pack(side='right')

        self.sync_lbl = tk.Label(
            card3,
            textvariable=self.sync_status_var,
            font=('Segoe UI', 8),
            fg=GREEN if load_config().get('refresh_token') else TEXT_MUTED,
            bg=BG_CARD,
            anchor='w',
            justify='left',
            wraplength=475,
        )
        self.sync_lbl.pack(fill='x', pady=(2, 0))

        # Status bar
        self.status_lbl = tk.Label(
            self.root,
            textvariable=self.status_var,
            font=('Segoe UI', 9),
            fg=TEXT_MUTED,
            bg=BG_DARK,
            wraplength=510,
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

    def _set_sync_status(self, text: str, color: str = TEXT_MUTED):
        def _apply():
            self.sync_status_var.set(text)
            self.sync_lbl.configure(fg=color)
        self._ui(_apply)

    def _set_badge(self, text: str, fg: str):
        self._ui(lambda: self.badge.configure(text=text, fg=fg))

    def _connect_admin(self):
        email = self.email_var.get().strip()
        password = self.pass_var.get()
        code_filter = self.code_var.get().strip().upper()
        save_config({'code_filter': code_filter})

        if not (self.sb_url and self.sb_key):
            self._set_sync_status('Configuration Supabase introuvable (supabase-config.js).', RED)
            return
        if not email or not password:
            self._set_sync_status('Entrez votre email et mot de passe Admin CVisual.', GOLD)
            return

        self.login_btn.configure(state='disabled')
        self._set_sync_status('Connexion Admin Supabase...', GOLD)

        def _do_login():
            session, err = supabase_auth_password(self.sb_url, self.sb_key, email, password)
            self._ui(lambda: self.login_btn.configure(state='normal'))
            if not session or not session.get('refresh_token'):
                self._set_sync_status(f'Échec connexion Admin : {err}', RED)
                return
            save_config({
                'admin_email': email,
                'refresh_token': session['refresh_token'],
                'code_filter': code_filter,
            })
            self._ui(lambda: self.pass_var.set(''))
            self._set_sync_status(f'Auto-sync activé ({email}) ! Le lien sera mis à jour automatiquement.', GREEN)
            # If currently online with a verified live URL, sync the active session's bound gallery code safely
            with self._lock:
                live_url = self._live_url
                bound_code = self._session_code
            if live_url and bound_code:
                ok, msg = self._sync_live_url(self.sb_url, self.sb_key, live_url, bound_code)
                if ok:
                    self._set_badge('● EN LIGNE • SYNC ✓', GREEN)
                    self._set_sync_status(f'Sync Admin ✓ ({msg})', GREEN)
                elif msg:
                    self._set_sync_status(f'Erreur Sync Admin : {msg}', GOLD)

        threading.Thread(target=_do_login, daemon=True).start()

    def _sync_live_url(self, sb_url: str, sb_key: str, expected_url: str, code_filter: str) -> tuple[bool, str]:
        """Serialize Supabase PATCHes and refuse to publish any URL that is no longer the active live tunnel."""
        with self._sync_lock:
            with self._lock:
                if not expected_url or self._live_url != expected_url:
                    return False, ''
            if not load_config().get('refresh_token'):
                return False, 'Non connecté'
            ok, msg = sync_bridge_url_to_supabase(sb_url, sb_key, expected_url, code_filter)
            if ok:
                with self._lock:
                    if self._live_url == expected_url:
                        self._synced_target = (expected_url, code_filter.strip().upper())
            return ok, msg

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
            save_config({'last_folder': selected})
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

        session_code = self.code_var.get().strip().upper()
        self.code_var.set(session_code)
        save_config({'last_folder': folder, 'code_filter': session_code})

        with self._lock:
            self._session_id += 1
            session_id = self._session_id
            self._session_code = session_code
            stop_event = threading.Event()
            self.stop_event = stop_event
        self.running = True
        set_prevent_sleep(True)
        self.url_var.set('')
        self.copy_btn.configure(state='disabled')
        self.pick_btn.configure(state='disabled')
        self.code_entry.configure(state='disabled')
        self.action_btn.configure(text='Arrêter le partage', bg='#DC2626', fg=TEXT_MAIN, activebackground='#B91C1C')
        self._set_badge('● CONNEXION...', GOLD)
        self._set_status('Démarrage du serveur local sécurisé...', GOLD)

        threading.Thread(
            target=self._run_worker,
            args=(Path(folder).resolve(), session_id, stop_event, session_code),
            daemon=True,
        ).start()

    def _is_active_session(self, session_id: int, stop_event: threading.Event) -> bool:
        with self._lock:
            return session_id == self._session_id and not stop_event.is_set()

    def _run_worker(self, root_dir: Path, session_id: int, stop_event: threading.Event, session_code: str):
        if not ensure_pillow(lambda m: self._set_status(m, GOLD) if self._is_active_session(session_id, stop_event) else None):
            self._fail('Pillow est requis pour protéger les photos avec filigrane (pip install pillow).', session_id, stop_event)
            return

        if not self._is_active_session(session_id, stop_event):
            return

        import importlib
        import server as bridge_server
        importlib.reload(bridge_server)

        if not bridge_server.HAS_PIL:
            self._fail('Pillow introuvable. Impossible de démarrer sans filigrane.', session_id, stop_event)
            return

        sb_url, sb_key = bridge_server.load_supabase_config()
        authorizer = bridge_server.GalleryAuthorizer(sb_url, sb_key, enabled=True)
        handler_cls = bridge_server.create_handler(root_dir, authorizer)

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

        ok_local, err_local = verify_health(f'http://127.0.0.1:{port}', timeout=5.0)
        if not ok_local:
            self._fail(f'Le serveur local ne répond pas ({err_local}).', session_id, stop_event)
            return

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
                    '-o', 'ServerAliveCountMax=3',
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

        # Persistent auto-reconnect loop while the user keeps sharing active
        reconnect_attempt = 0
        while self._is_active_session(session_id, stop_event):
            connected = False
            last_err = ''
            for name, cmd, pattern in candidates:
                if not self._is_active_session(session_id, stop_event):
                    return
                prefix = 'Reconnexion' if reconnect_attempt > 0 else 'Ouverture'
                self._set_badge('● RECONNEXION...' if reconnect_attempt > 0 else '● CONNEXION...', GOLD)
                self._set_status(f'{prefix} du tunnel HTTPS ({name})...', GOLD)
                url, proc, err = self._launch_and_verify_tunnel(cmd, pattern, session_id, stop_event)
                if url and proc:
                    if not self._is_active_session(session_id, stop_event):
                        self._kill_proc(proc)
                        return
                    with self._lock:
                        if session_id != self._session_id or stop_event.is_set():
                            self._kill_proc(proc)
                            return
                        self._live_url = url
                        self._synced_target = ('', '')
                    connected = True
                    reconnect_attempt = 0
                    self._on_tunnel_ready(url, session_id, stop_event, sb_url, sb_key, session_code)
                    self._watch_tunnel(url, proc, session_id, stop_event, sb_url, sb_key, session_code)
                    with self._lock:
                        if session_id == self._session_id and self._live_url == url:
                            self._live_url = ''
                            self._synced_target = ('', '')
                    self._kill_proc(proc)
                    if not self._is_active_session(session_id, stop_event):
                        return
                    reconnect_attempt += 1
                    self._ui(lambda: self.url_var.set(''))
                    self._ui(lambda: self.copy_btn.configure(state='disabled', bg='#262626', fg=TEXT_MAIN))
                    self._set_badge('● RECONNEXION...', GOLD)
                    self._set_status('Tunnel interrompu — reconnexion automatique dans 3s...', GOLD)
                    if stop_event.wait(timeout=3.0):
                        return
                    break
                last_err = f'{name}: {err}'

            if not connected:
                reconnect_attempt += 1
                wait_sec = min(30.0, 5.0 * reconnect_attempt)
                self._set_badge('● RECONNEXION...', GOLD)
                self._set_status(
                    f'Connexion indisponible ({last_err}). Nouvelle tentative automatique dans {int(wait_sec)}s...',
                    GOLD,
                )
                if stop_event.wait(timeout=wait_sec):
                    return

    def _watch_tunnel(self, url: str, proc, session_id: int, stop_event: threading.Event, sb_url: str, sb_key: str, session_code: str):
        """Monitor active tunnel health every 45s and retry pending Supabase sync every 15s."""
        consecutive_failures = 0
        next_check = time.monotonic() + 45.0
        next_sync_retry = time.monotonic() + 15.0
        while self._is_active_session(session_id, stop_event):
            if proc.poll() is not None:
                return
            now = time.monotonic()
            if now >= next_sync_retry:
                with self._lock:
                    needs_sync = (self._live_url == url and self._synced_target != (url, session_code))
                if needs_sync and session_code and load_config().get('refresh_token'):
                    ok, msg = self._sync_live_url(sb_url, sb_key, url, session_code)
                    if ok and self._is_active_session(session_id, stop_event):
                        self._set_badge('● EN LIGNE • SYNC ✓', GREEN)
                        self._set_sync_status(f'Lien mis à jour automatiquement dans Admin ({msg}).', GREEN)
                next_sync_retry = now + 15.0
            if now >= next_check:
                ok, _ = verify_health(url, timeout=8.0)
                if ok:
                    consecutive_failures = 0
                else:
                    consecutive_failures += 1
                    if consecutive_failures >= 2:
                        return
                next_check = now + 45.0
            stop_event.wait(timeout=1.0)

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

    def _on_tunnel_ready(self, url: str, session_id: int, stop_event: threading.Event, sb_url: str, sb_key: str, session_code: str):
        # Attempt automatic Supabase Admin sync if logged in and gallery code is bound to this session
        synced_ok, sync_msg = (False, '')
        if load_config().get('refresh_token'):
            synced_ok, sync_msg = self._sync_live_url(sb_url, sb_key, url, session_code)

        def _apply():
            if not self._is_active_session(session_id, stop_event):
                return
            self.url_var.set(url)
            self.copy_btn.configure(state='normal', bg=GOLD, fg='#0A0A0A', activebackground=GOLD_HOVER)
            self.root.clipboard_clear()
            self.root.clipboard_append(url)
            self.root.update()
            if synced_ok:
                self.badge.configure(text='● EN LIGNE • SYNC ✓', fg=GREEN)
                self.sync_status_var.set(f'Lien mis à jour automatiquement dans Admin ({sync_msg}).')
                self.sync_lbl.configure(fg=GREEN)
                self.status_var.set(
                    'En ligne et synchronisé ! Vos clients peuvent sélectionner leurs photos. Laissez cette fenêtre ouverte.'
                )
            else:
                self.badge.configure(text='● EN LIGNE', fg=GREEN)
                if sync_msg and sync_msg != 'Non connecté':
                    self.sync_status_var.set(f'Auto-sync Admin : {sync_msg}')
                    self.sync_lbl.configure(fg=GOLD)
                self.status_var.set(
                    'Lien vérifié et COPIÉ ! Collez-le (Ctrl+V) dans Admin → Sélection Photos, ou connectez Admin ci-dessus pour l’auto-sync.'
                )
            self.status_lbl.configure(fg=GREEN)
        self._ui(_apply)

    def _fail(self, message: str, session_id: int, stop_event: threading.Event):
        if not self._is_active_session(session_id, stop_event):
            return
        self._cleanup_runtime()
        set_prevent_sleep(False)
        def _apply():
            if not self._is_active_session(session_id, stop_event):
                return
            self.running = False
            self.pick_btn.configure(state='normal')
            self.code_entry.configure(state='normal')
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
        set_prevent_sleep(False)
        self.running = False
        self.url_var.set('')
        self.pick_btn.configure(state='normal')
        self.code_entry.configure(state='normal')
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
            self._live_url = ''
            self._session_code = ''
            self._synced_target = ('', '')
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
        set_prevent_sleep(False)
        self.root.destroy()


def main():
    root = tk.Tk()
    VisualBridgeApp(root)
    root.mainloop()


if __name__ == '__main__':
    main()
