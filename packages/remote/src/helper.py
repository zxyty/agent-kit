# The far side of a connection: runs in memory (its text comes on stdin), reads requests from stdin, answers on stdout.
# One frame = 4-byte header length, 4-byte body length, JSON header, body. Standard library only, Python 3.6 or later.
import errno, json, os, queue, re, shutil, signal, stat, struct, subprocess, sys, tempfile, threading, time

IN = os.dup(0)
OUT = os.dup(1)
null = os.open(os.devnull, os.O_RDWR)
os.dup2(null, 0)
os.dup2(null, 1)
for s in (signal.SIGHUP, signal.SIGINT, signal.SIGPIPE):
    signal.signal(s, signal.SIG_IGN)

CHUNK = 65536
WINDOW = 4 * 1024 * 1024        # what one process may have on its way, not yet taken by the other side
SILENT = 600                    # no word from the other side for this long: it is gone
CLIENT = sys.argv[1] if len(sys.argv) > 1 else 'x'
# (its real path: git names files by theirs, and a Mac's /var and /tmp are links)
TMP = os.path.join(os.path.realpath(os.environ.get('TMPDIR') or '/tmp'), 'agent-%d-%s' % (os.getuid(), re.sub(r'[^A-Za-z0-9]', '', CLIENT)))

out_lock = threading.Lock()
procs = {}
procs_lock = threading.Lock()
locks = {}
parts = set()                   # files on their way here in pieces, beside where they will be
heard = time.time()


def send(head, body=b''):
    h = json.dumps(head).encode()
    data = memoryview(struct.pack('>II', len(h), len(body)) + h + body)
    with out_lock:
        try:
            while data:
                data = data[os.write(OUT, data):]
        except OSError:
            leave()


def leave(polite=False):
    with procs_lock:
        live = list(procs.values())
    for p in live:
        p.kill(signal.SIGTERM)
    end = time.time() + 2
    while live and time.time() < end:
        live = [p for p in live if p.alive()]
        time.sleep(0.05)
    for p in live:
        p.kill(signal.SIGKILL)
    for path in list(parts):
        try:
            os.unlink(path)
        except OSError:
            pass
    if polite:
        shutil.rmtree(TMP, ignore_errors=True)
    os._exit(0)


def scratch():
    """A folder only this account can read; one somebody else put there is not used."""
    try:
        os.mkdir(TMP, 0o700)
    except FileExistsError:
        s = os.lstat(TMP)
        if not stat.S_ISDIR(s.st_mode) or s.st_uid != os.getuid() or s.st_mode & 0o077:
            raise OSError(errno.EACCES, 'temporary folder is not private', TMP)
    return TMP


# the locale was set for this program's own sake: what runs from here gets the machine's
if 'AGENT_LC_ALL' in os.environ:
    os.environ['LC_ALL'] = os.environ.pop('AGENT_LC_ALL')
    if not os.environ['LC_ALL']:
        del os.environ['LC_ALL']


def sweep():
    """Temporary folders of connections that ended without a word, untouched for a week."""
    try:
        base, mine = os.path.split(TMP)
        for name in os.listdir(base):
            m = re.match(r'agent-%d-([0-9a-f]{18})$' % os.getuid(), name)
            path = os.path.join(base, name)
            if not m or name == mine:
                continue
            s = os.lstat(path)
            if not stat.S_ISDIR(s.st_mode) or s.st_uid != os.getuid() or time.time() - s.st_mtime < 7 * 86400:
                continue
            if m.group(1) not in subprocess.check_output(['ps', '-eo', 'args'], stderr=subprocess.DEVNULL).decode('utf-8', 'replace'):
                shutil.rmtree(path, ignore_errors=True)
    except Exception:
        pass


# --- the environment of the person's own terminal: what they set up in their profile (PATH above all)
login = dict(os.environ)
login_ready = threading.Event()
PROFILE = 30                    # a profile may take this long (a version manager on a slow disk does take its time)


def shell_env(shell, how, env, until):
    mark = '@@%d@@' % os.getpid()
    # (this very text is in the environment it reads, marks and all: left out, or the answer would seem to end inside it)
    code = 'import os,json,sys;e=dict(os.environ);e.pop("AGENT_ENV_CODE",0);sys.stdout.write(%r+json.dumps(e)+%r)' % (mark, mark)
    p = subprocess.Popen([shell] + how + ['-c', "'%s' -c \"$AGENT_ENV_CODE\"" % sys.executable], stdin=subprocess.DEVNULL,
                         stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, start_new_session=True, env=dict(env, AGENT_ENV_CODE=code))
    timer = threading.Timer(max(0.1, until - time.monotonic()), lambda: os.killpg(p.pid, signal.SIGKILL))
    timer.start()
    try:
        text = p.communicate()[0].decode('utf-8', 'replace')
    finally:
        timer.cancel()
    found = json.loads(text.split(mark)[1])
    for k in ('SHLVL', '_', 'PWD', 'OLDPWD'):
        found.pop(k, None)
    return found


def skips_bashrc():
    """A login bash reads the first of these only; one that does not lead on to ~/.bashrc leaves out what is set there."""
    home = os.path.expanduser('~')
    if not os.path.isfile(os.path.join(home, '.bashrc')):
        return False
    for name in ('.bash_profile', '.bash_login', '.profile'):
        try:
            with open(os.path.join(home, name), encoding='utf-8', errors='replace') as f:
                return 'bashrc' not in f.read()
        except OSError:
            pass
    return True


def read_login():
    global login
    try:
        until = time.monotonic() + PROFILE
        try:
            import pwd
            shell = pwd.getpwuid(os.getuid()).pw_shell
        except Exception:
            shell = os.environ.get('SHELL')
        if shell and os.access(shell, os.X_OK) and not re.search(r'(nologin|false)$', shell):
            login = dict(login, **shell_env(shell, ['-l', '-i'], os.environ, until))
            if os.path.basename(shell) == 'bash' and skips_bashrc():
                login = dict(login, **shell_env(shell, ['-i'], login, until))
    except Exception:
        pass
    login_ready.set()


# --- files
def version(s):
    return '%d:%d:%d:%d:%d' % (s.st_dev, s.st_ino, s.st_size, s.st_mtime_ns, s.st_ctime_ns)


def kind(s):
    m = s.st_mode
    return 'file' if stat.S_ISREG(m) else 'directory' if stat.S_ISDIR(m) else 'symlink' if stat.S_ISLNK(m) else 'other'


def info(s):
    return {'version': version(s), 'type': kind(s), 'size': s.st_size, 'mode': stat.S_IMODE(s.st_mode)}


def probe(path):
    try:
        return os.stat(path)
    except (FileNotFoundError, NotADirectoryError):
        return None


def display(cwd, path):
    if path == '~' or path.startswith('~/'):
        path = os.path.expanduser('~') + path[1:]
    raw = os.path.join(cwd or os.path.expanduser('~'), path)
    return raw if '..' in raw.split('/') else os.path.normpath(raw)


def real(shown):
    key = os.path.realpath(shown)
    if not os.path.lexists(key):
        at = os.path.dirname(key)
        while not os.path.lexists(at) and at != '/':
            at = os.path.dirname(at)
        if not os.path.isdir(at):
            raise OSError(errno.ENOTDIR, 'a parent path segment is not a directory', shown)
    return key


def op_resolve(q, body):
    shown = display(q.get('cwd'), q['path'])
    key = real(shown)
    s = probe(key)
    return {'display': shown, 'key': key, 'info': info(s) if s else None}


def op_stat(q, body):
    s = probe(q['path'])
    return {'info': info(s) if s else None}


def op_lstat(q, body):
    try:
        return {'info': info(os.lstat(display(q.get('cwd'), q['path'])))}
    except (FileNotFoundError, NotADirectoryError):
        return {'info': None}


def op_list(q, body):
    out = []
    for name in sorted(os.listdir(q['path'])):
        full = os.path.join(q['path'], name)
        try:
            key = os.path.realpath(full)
            s = probe(key)
        except OSError:
            key, s = full, None
        out.append([name, key, info(s) if s else None])
    return {}, json.dumps(out).encode()


def op_read(q, body):
    """A regular file, whole or a part; its bytes go in pieces, so other answers get between them."""
    # (a pipe with nobody at its other end would hold an ordinary open for good)
    with os.fdopen(os.open(q['path'], os.O_RDONLY | os.O_NONBLOCK), 'rb', buffering=0) as f:
        s = os.fstat(f.fileno())
        if not stat.S_ISREG(s.st_mode):
            return {'refused': 'not-file'}
        if q.get('unless') == version(s):
            return {'same': True}
        if 'max' in q and s.st_size > q['max']:
            return {'refused': 'too-large', 'info': info(s)}
        left = q.get('length', q['max'] + 1 if 'max' in q else None)
        if q.get('offset'):
            f.seek(q['offset'])
        total = 0
        while left is None or left > 0:
            piece = f.read(CHUNK if left is None else min(CHUNK, left))
            if not piece:
                break
            total += len(piece)
            if left is not None:
                left -= len(piece)
            send({'id': q['id'], 'more': 1}, piece)
        if 'max' in q and total > q['max']:
            return {'refused': 'too-large', 'info': info(s)}
        return {'info': info(s)}


def lock_of(path):
    with procs_lock:
        return locks.setdefault(path, threading.Lock())


def guard(s, expect):
    if expect is None:
        return None
    if expect['kind'] == 'createIfAbsent':
        return 'exists' if s else None
    return 'gone' if s is None else 'stale' if version(s) != expect['version'] else None


def basis(path, limit):
    """What was there before, for showing the difference: sent only when it is not too much."""
    try:
        with open(path, 'rb') as f:
            data = f.read(limit)
        return None if len(data) >= limit else data
    except OSError:
        return None


def op_tmppart(q, body):
    """A piece of a long file; the first one (no `path` yet) makes the file, in the folder it is for."""
    path = q.get('path')
    if path is None:
        os.makedirs(q['folder'], exist_ok=True)
        fd, path = tempfile.mkstemp(prefix='.part-', suffix='.tmp', dir=q['folder'])
        parts.add(path)
    elif path in parts:
        fd = os.open(path, os.O_WRONLY)
    else:
        raise OSError(errno.ENOENT, 'no such part', path)
    try:
        at, data = q.get('offset', 0), memoryview(body)
        while data:
            n = os.pwrite(fd, data, at)
            at, data = at + n, data[n:]
    except OSError:
        if 'path' not in q:
            parts.discard(path)
            os.unlink(path)
        raise
    finally:
        os.close(fd)
    return {'path': path}


def op_tmpdrop(q, body):
    if q['path'] in parts:
        parts.discard(q['path'])
        os.unlink(q['path'])
    return {}


def op_place(q, body):
    """A file that came in pieces gets its name, unless something has it already."""
    part, path = q['from'], q['path']
    if part not in parts:
        raise OSError(errno.ENOENT, 'no such part', part)
    os.chmod(part, 0o666 & ~mask)
    try:
        os.link(part, path)
        os.unlink(part)
    except FileExistsError:
        return {'refused': 'exists'}
    except OSError:
        if os.path.lexists(path):
            return {'refused': 'exists'}
        os.rename(part, path)       # a file system without hard links
    parts.discard(part)
    return {}


def op_write(q, body):
    path = q['path']
    with lock_of(path):
        s = probe(path)
        if s and not stat.S_ISREG(s.st_mode):
            return {'refused': 'not-file'}
        no = guard(s, q.get('expect'))
        if no:
            return {'refused': no}
        before = basis(path, q['basis']) if s and q.get('basis') else None
        folder = os.path.dirname(path)
        os.makedirs(folder, exist_ok=True)
        fd, tmp = tempfile.mkstemp(prefix='.' + os.path.basename(path)[:100] + '.', suffix='.tmp', dir=folder)
        try:
            with os.fdopen(fd, 'wb') as f:
                f.write(body)
                f.flush()
                mode = q.get('mode')
                if mode is None and s:
                    mode = stat.S_IMODE(s.st_mode)
                if mode is None:
                    mode = 0o666 & ~mask
                if s:
                    # who owns it stays as it was (root editing another account's file)
                    try:
                        os.fchown(f.fileno(), s.st_uid, s.st_gid)
                    except OSError:
                        pass
                os.fchmod(f.fileno(), mode)
            if (q.get('expect') or {}).get('kind') == 'createIfAbsent':
                try:
                    os.link(tmp, path)
                    os.unlink(tmp)
                except FileExistsError:
                    os.unlink(tmp)
                    return {'refused': 'exists'}
                except OSError:
                    os.rename(tmp, path)        # a file system without hard links
            else:
                os.rename(tmp, path)
        except BaseException:
            try:
                os.unlink(tmp)
            except OSError:
                pass
            raise
        return {'created': s is None, 'info': info(os.stat(path)), 'before': before is not None}, before or b''


def op_delete(q, body):
    path = q['path']
    with lock_of(path):
        s = probe(path)
        no = 'gone' if s is None else 'not-file' if not stat.S_ISREG(s.st_mode) else guard(s, q.get('expect'))
        if no:
            return {'refused': no}
        before = basis(path, q['basis']) if q.get('basis') else None
        os.unlink(path)
        return {'before': before is not None}, before or b''


def op_real(q, body):
    """The nearest existing ancestor's real path, the rest as spelled."""
    return {'path': os.path.realpath(q['path'])}


def op_tmpdir(q, body):
    return {'path': tempfile.mkdtemp(prefix='', dir=scratch())}


def op_tmpmake(q, body):
    if not q['path'].startswith(TMP + '/'):
        raise OSError(errno.EACCES, 'not in the temporary folder', q['path'])
    os.makedirs(q['path'], exist_ok=True)
    return {}


def op_tmpfile(q, body):
    folder = os.path.join(scratch(), q['folder'])
    os.makedirs(folder, mode=0o700, exist_ok=True)
    fd, path = tempfile.mkstemp(prefix='', suffix='-' + q['name'], dir=folder)
    with os.fdopen(fd, 'wb') as f:
        f.write(body)
    return {'path': path}


def op_tmpcopy(q, body):
    """A file copied into the temporary folder (missing: nothing to copy)."""
    if not q['to'].startswith(TMP + '/'):
        raise OSError(errno.EACCES, 'not in the temporary folder', q['to'])
    os.makedirs(os.path.dirname(q['to']), exist_ok=True)
    try:
        shutil.copyfile(q['from'], q['to'])
        return {'copied': True}
    except FileNotFoundError:
        return {'copied': False}


def op_tmpremove(q, body):
    path = os.path.normpath(q['path'])
    if path.startswith(TMP + '/'):
        shutil.rmtree(path, ignore_errors=True)
    return {}


def op_which(q, body):
    login_ready.wait(PROFILE + 1)
    env = q.get('env') or {}
    return {'path': shutil.which(q['name'], path=env.get('PATH') or login.get('PATH'))}


# --- processes
class Proc:
    def __init__(self, q):
        self.id = q['id']
        self.sent = 0
        self.room = threading.Condition()
        self.spill = q.get('spill') or {}
        login_ready.wait(PROFILE + 1)
        env = {k: v for k, v in login.items() if not re.search('KEY|PASSWORD|SECRET|TOKEN', k, re.I)}
        for k, v in (q.get('env') or {}).items():
            if v is None:
                env.pop(k, None)
            else:
                env[k] = v
        env['PWD'] = q['cwd']
        self.p = subprocess.Popen(q['argv'], cwd=q['cwd'], env=env, start_new_session=True,
                                  stdin=subprocess.PIPE if q.get('stdin') else subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        self.over = False
        self.killed = False
        self.held = 0
        self.moved = time.time()
        self.pumps = [threading.Thread(target=self.pump, args=a, daemon=True) for a in ((self.p.stdout, 'out'), (self.p.stderr, 'err'))]
        self.input = queue.Queue()
        if q.get('stdin') == 'pipe':
            threading.Thread(target=self.feed, daemon=True).start()

    def feed(self):
        # apart from the connection: a process that does not read holds up nobody else
        try:
            while True:
                data = self.input.get()
                if data is None:
                    break
                self.p.stdin.write(data)
                self.p.stdin.flush()
            self.p.stdin.close()
        except (OSError, ValueError):
            pass

    def start(self):
        for t in self.pumps:
            t.start()
        threading.Thread(target=self.wait, daemon=True).start()

    def pump(self, stream, name):
        fd = stream.fileno()
        rule = self.spill.get(name)
        kept, total, file = [], 0, None
        while True:
            try:
                data = os.read(fd, CHUNK)
            except OSError:
                break
            if not data:
                break
            total += len(data)
            self.moved = time.time()
            if rule:
                # more than fits in the reply: all of it in a file here, where its tools can read it
                try:
                    if file is None:
                        kept.append(data)
                        if total > rule['after']:
                            folder = os.path.join(scratch(), 'output')
                            os.makedirs(folder, mode=0o700, exist_ok=True)
                            h, path = tempfile.mkstemp(prefix='', suffix='-%s.log' % name, dir=folder)
                            file = os.fdopen(h, 'wb', buffering=0)
                            file.write(b''.join(kept))
                            kept = []
                            send({'id': self.id, 'ev': 'spill', 'of': name, 'path': path})
                    elif total > rule['max']:
                        file.close()
                        os.unlink(path)
                        send({'id': self.id, 'ev': 'spill', 'of': name, 'path': None})
                        file, rule = None, None
                    else:
                        file.write(data)
                except OSError:
                    if file is not None:
                        send({'id': self.id, 'ev': 'spill', 'of': name, 'path': None})
                    file, rule, kept = None, None, []
            with self.room:
                self.held += 1
                while self.sent > WINDOW and not (self.killed and self.over):
                    self.room.wait()
                self.held -= 1
                self.moved = time.time()
                self.sent += len(data)
            send({'id': self.id, 'ev': name}, data)
        if file is not None:
            file.close()
        send({'id': self.id, 'ev': 'end', 'of': name})

    def wait(self):
        code = self.p.wait()
        send({'id': self.id, 'ev': 'exit', 'code': code if code >= 0 else None, 'signal': signal.Signals(-code).name if code < 0 else None})
        tick = 0.01
        while self.alive():
            time.sleep(tick)
            tick = min(0.5, tick * 1.5)
        with self.room:
            self.over = True
            self.room.notify_all()
        # its last words may still be on the way, at the pace they are read; a pipe something else keeps open is not waited for
        self.moved = time.time()
        while any(t.is_alive() for t in self.pumps) and (self.held or time.time() - self.moved < 0.5):
            time.sleep(0.01)
        with procs_lock:
            procs.pop(self.id, None)
        send({'id': self.id, 'ev': 'gone'})

    def alive(self):
        """Whether anything of it still runs (what it started in the background included)."""
        if self.over:
            return False
        try:
            os.killpg(self.p.pid, 0)
            return True
        except ProcessLookupError:
            return self.p.returncode is None
        except PermissionError:
            return True

    def kill(self, sig):
        with self.room:
            self.killed = True
            self.room.notify_all()
        if self.over:
            return
        try:
            os.killpg(self.p.pid, sig)
        except OSError:
            pass


def op_spawn(q, body):
    p = Proc(q)
    with procs_lock:
        procs[p.id] = p
    if q.get('stdin') == 'data':
        def feed():
            try:
                p.p.stdin.write(body)
                p.p.stdin.close()
            except OSError:
                pass
        threading.Thread(target=feed, daemon=True).start()
    send({'id': p.id, 'ev': 'started', 'pid': p.p.pid})
    p.start()
    return None


def op_hello(q, body):
    before = q.get('before')
    if before:
        # the one this connection replaces, if it has not noticed yet that nobody listens; and only that one
        try:
            args = subprocess.check_output(['ps', '-o', 'args=', '-p', str(before)], stderr=subprocess.DEVNULL).decode('utf-8', 'replace')
            if CLIENT in args:
                os.kill(before, signal.SIGTERM)
        except Exception:
            pass
    login_ready.wait(8)
    u = os.uname()
    system = ''
    try:
        with open('/etc/os-release') as f:
            system = dict(l.rstrip('\n').split('=', 1) for l in f if '=' in l).get('PRETTY_NAME', '').strip('"')
    except OSError:
        pass
    path = login.get('PATH')
    return {'pid': os.getpid(), 'home': os.path.realpath(os.path.expanduser('~')), 'user': login.get('USER') or login.get('LOGNAME') or str(os.getuid()),
            'host': u.nodename, 'kernel': u.sysname, 'arch': u.machine, 'system': system, 'tmp': TMP,
            'rg': shutil.which('rg', path=path), 'git': shutil.which('git', path=path), 'bash': shutil.which('bash', path=path)}


def run(q, body):
    try:
        a = globals()['op_' + q['op']](q, body)
    except OSError as e:
        a = {'error': errno.errorcode.get(e.errno, 'EIO'), 'message': e.strerror or str(e)}
    except Exception as e:
        a = {'error': 'EIO', 'message': '%s: %s' % (type(e).__name__, e)}
    if a is None:
        return
    head, data = a if isinstance(a, tuple) else (a, b'')
    head['id'] = q['id']
    send(head, data)


def take(n):
    out = bytearray()
    while len(out) < n:
        piece = os.read(IN, min(1 << 20, n - len(out)))
        if not piece:
            leave()
        out += piece
    return bytes(out)


def watch():
    # counted in turns, not by the clock: a computer that slept for an hour has not been silent for one
    last, quiet = heard, 0
    while True:
        time.sleep(30)
        last, quiet = heard, quiet + 1 if heard == last else 0
        if quiet * 30 > SILENT:
            leave()


mask = os.umask(0o022)
os.umask(mask)
signal.signal(signal.SIGTERM, lambda *a: threading.Thread(target=leave).start())
threading.Thread(target=read_login, daemon=True).start()
threading.Thread(target=watch, daemon=True).start()
threading.Thread(target=sweep, daemon=True).start()
while True:
    a, b = struct.unpack('>II', take(8))
    q = json.loads(take(a).decode())
    body = take(b) if b else b''
    heard = time.time()
    op = q['op']
    if op == 'ping':
        send({'id': q['id']})
    elif op == 'bye':
        leave(True)
    elif op in ('in', 'eof', 'kill', 'ack'):
        with procs_lock:
            p = procs.get(q['id'])
        if p is None:
            continue
        if op == 'ack':
            with p.room:
                p.sent -= q['n']
                p.room.notify_all()
        elif op == 'kill':
            p.kill(getattr(signal, q['signal']))
        else:
            p.input.put(body if op == 'in' else None)
    else:
        threading.Thread(target=run, args=(q, body), daemon=True).start()
