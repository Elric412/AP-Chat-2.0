/**
 * Python audit-hook guard shared by every Python execution route.
 * It is installed before user code runs and confines filesystem, process and
 * network access to the prepared workspace, using only stdlib at runtime.
 */
export const PYTHON_AUDIT_GUARD = String.raw`
def _install_sandbox_guard():
    import sys, os
    root = os.path.realpath(os.getcwd())
    # Only the interpreter's own library directory is readable outside the root;
    # sys.prefix is /usr on many Linux hosts and would expose the whole /usr tree.
    stdlib = (os.path.realpath(os.path.dirname(os.__file__)),)
    blocked_events = frozenset({
        'os.system', 'subprocess.Popen', 'os.exec', 'os.spawn', 'os.posix_spawn',
        'os.fork', 'os.forkpty', 'pty.spawn', 'os.chroot', 'os.setuid', 'os.setgid',
        'os.kill', 'os.killpg', 'os.setsid', 'os.setpgid',
        'ctypes.dlopen', 'ctypes.dlsym', 'ctypes.cdata',
        'socket.connect', 'socket.bind', 'socket.getaddrinfo', 'socket.sethostname',
        'webbrowser.open',
    })
    blocked_modules = frozenset({
        'subprocess', 'ctypes', 'socket', 'pty', '_posixsubprocess', 'multiprocessing', 'resource',
    })
    forbidden = ('/proc', '/sys', '/dev', '/root', '/etc/shadow', '/etc/sudoers')
    write_events = frozenset({
        'os.remove', 'os.rename', 'os.mkdir', 'os.rmdir', 'os.chdir', 'os.truncate',
        'os.link', 'os.symlink', 'os.chmod', 'os.chown', 'os.utime',
        'shutil.copyfile', 'shutil.move', 'shutil.copytree', 'shutil.rmtree',
        'shutil.copymode', 'shutil.copystat',
    })
    read_events = frozenset({'os.listdir', 'os.scandir'})

    def under(path, roots):
        try:
            real = os.path.realpath(path)
        except Exception:
            return False
        return any(real == r or real.startswith(r + os.sep) for r in roots)

    def text_of(value):
        if isinstance(value, bytes):
            return value.decode('utf-8', 'replace')
        if isinstance(value, str):
            return value
        try:
            candidate = os.fspath(value)
        except Exception:
            return None
        if isinstance(candidate, bytes):
            return candidate.decode('utf-8', 'replace')
        return candidate if isinstance(candidate, str) else None

    def check_forbidden(path):
        if path is None:
            return
        if any(path == p or path.startswith(p + '/') for p in forbidden):
            raise PermissionError('sandbox: access to %s is not permitted' % path)

    def hook(event, args):
        if event in blocked_events:
            raise PermissionError('sandbox: %s is not permitted' % event)
        if event == 'import' and args and str(args[0]).split('.')[0] in blocked_modules:
            raise PermissionError('sandbox: import %s is not permitted' % args[0])
        if event in write_events:
            for value in args:
                candidate = text_of(value)
                if candidate is not None and not under(candidate, (root,)):
                    raise PermissionError('sandbox: path operation outside the sandbox directory')
        if event in read_events:
            for value in args:
                candidate = text_of(value)
                if candidate is None:
                    continue
                check_forbidden(candidate)
                if not under(candidate, (root,)) and not under(candidate, stdlib):
                    raise PermissionError('sandbox: %s is outside the sandbox directory' % candidate)
        if event == 'open' and args:
            target = args[0]
            if isinstance(target, int):
                return
            path = text_of(target)
            if not path:
                return
            check_forbidden(path)
            if under(path, (root,)):
                return
            mode = args[1] if len(args) > 1 else None
            flags = args[2] if len(args) > 2 else None
            writing = isinstance(mode, str) and any(c in mode for c in 'wax+')
            if isinstance(flags, int):
                write_flags = os.O_WRONLY | os.O_RDWR | os.O_CREAT | os.O_APPEND | os.O_TRUNC
                writing = writing or bool(flags & write_flags)
            if writing or not under(path, stdlib):
                raise PermissionError('sandbox: %s is outside the sandbox directory' % path)

    sys.addaudithook(hook)

_install_sandbox_guard()
del _install_sandbox_guard
`;
