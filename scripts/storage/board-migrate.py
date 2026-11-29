#!/usr/bin/env python3
"""Convert a stopped DeepBot root in a sibling staging directory, then atomically exchange their names on Linux."""
import argparse
import contextlib
import ctypes
import fcntl
import hashlib
import json
import os
from pathlib import Path
import shutil
import sqlite3
import stat
import subprocess
import time
import uuid


def sync_dir(path):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def manifest(root):
    digest = hashlib.sha256()
    size = 0
    for base, dirs, files in os.walk(root, followlinks=False):
        dirs.sort()
        for name in sorted(dirs + files):
            path = Path(base, name)
            rel = path.relative_to(root)
            if str(rel) in ('agent.lock', 'session.sqlite-shm', 'session.sqlite/board.sqlite-shm'):
                continue
            meta = path.lstat()
            if str(rel) in ('session.sqlite-wal', 'session.sqlite/board.sqlite-wal') and meta.st_size == 0:
                continue
            digest.update(os.fsencode(rel) + b'\0' + str(meta.st_mode).encode() + b'\0')
            if stat.S_ISLNK(meta.st_mode):
                digest.update(os.fsencode(os.readlink(path)))
            elif stat.S_ISREG(meta.st_mode):
                with path.open('rb') as f:
                    digest.update(hashlib.file_digest(f, 'sha256').digest())
                size += meta.st_size
            elif not stat.S_ISDIR(meta.st_mode):
                raise ValueError(f'unsupported file {rel}')
    return digest.hexdigest(), size


@contextlib.contextmanager
def offline_lock(root):
    path = root / 'agent.lock'
    try:
        fd = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    except FileExistsError:
        if path.is_symlink():
            raise ValueError('unexpected lock symlink')
        pid = int(path.read_text())
        if pid < 1:
            raise ValueError('invalid writer lock')
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            path.unlink()
        else:
            raise ValueError(f'writer active in {root} (pid {pid})')
        fd = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    with os.fdopen(fd, 'w') as f:
        f.write(str(os.getpid()))
        f.flush()
        os.fsync(f.fileno())
    try:
        yield
    finally:
        if path.exists() and path.read_text() == str(os.getpid()):
            path.unlink()


def exchange(left, right):
    libc = ctypes.CDLL(None, use_errno=True)
    if libc.renameat2(-100, os.fsencode(left), -100, os.fsencode(right), 2) != 0:
        err = ctypes.get_errno()
        raise OSError(err, os.strerror(err))
    sync_dir(left.parent)


def run(args):
    src, dst = args.root.absolute(), args.stage.absolute()
    if src != src.resolve() or dst != dst.resolve() or src.parent != dst.parent or src == dst:
        raise ValueError('root and stage must be distinct sibling directories without symlink components')
    journal = dst.with_name(dst.name + '.migration.json')
    mutex = dst.with_name(dst.name + '.migration.lock')
    with os.fdopen(os.open(mutex, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600), 'r+') as guard:
        fcntl.flock(guard, fcntl.LOCK_EX | fcntl.LOCK_NB)
        def save(state):
            tmp = journal.with_name(journal.name + '.' + str(uuid.uuid4()))
            with tmp.open('x') as f:
                json.dump(state, f)
                f.flush()
                os.fsync(f.fileno())
            os.replace(tmp, journal)
            sync_dir(journal.parent)
        if args.resume:
            state = json.loads(journal.read_text())
            if (state['root'], state['direction'], state['stage']) != (str(src), args.direction, str(dst)):
                raise ValueError('journal belongs to another conversion')
        else:
            if dst.exists() or journal.exists():
                raise FileExistsError('stage or journal already exists')
            state = dict(root=str(src), stage=str(dst), direction=args.direction, generation=str(uuid.uuid4()), phase='copy')
            save(state)
        tag = '.board-generation'
        if (src / tag).is_file() and (src / tag).read_text() == state['generation']:
            print(json.dumps(dict(state, phase='switched')))
            return
        original_db = src / 'session.sqlite'
        if original_db.is_dir():
            original_db /= 'board.sqlite'
        if original_db.is_symlink() or not original_db.is_file():
            raise ValueError('missing source SQLite database')
        with offline_lock(src):
            digest, size = manifest(src)
            if 'sourceHash' in state and state['sourceHash'] != digest:
                raise ValueError('source changed after staging; start a new conversion')
            state.update(sourceHash=digest, sourceBytes=size)
            if state['phase'] == 'copy':
                # An interrupted copy has no verified contents. Preserve it under a unique sibling name.
                if dst.exists():
                    if not (dst / tag).is_file() or (dst / tag).read_text() != state['generation']:
                        raise ValueError('stage ownership mismatch')
                    dst.rename(dst.with_name(dst.name + '.partial-' + str(uuid.uuid4())))
                if shutil.disk_usage(src.parent).free < size + original_db.stat().st_size * 2:
                    raise ValueError('insufficient space for staging and WAL')
                dst.mkdir(mode=0o700)
                (dst / tag).write_text(state['generation'])
                for p in src.iterdir():
                    if p.name in (tag, 'agent.lock', 'session.sqlite', 'session.sqlite-wal', 'session.sqlite-shm', 'session.sqlite-journal'):
                        continue
                    if p.is_symlink():
                        (dst / p.name).symlink_to(os.readlink(p))
                    elif p.is_dir():
                        shutil.copytree(p, dst / p.name, symlinks=True)
                    else:
                        shutil.copy2(p, dst / p.name)
                target_db = dst / 'session.sqlite'
                if args.direction == 'up':
                    target_db.mkdir(mode=0o700)
                    target_db /= 'board.sqlite'
                with contextlib.closing(sqlite3.connect(original_db.as_uri() + '?mode=ro', uri=True)) as source, contextlib.closing(sqlite3.connect(target_db)) as target:
                    source.backup(target)
                    assert target.execute('pragma integrity_check').fetchone() == ('ok',)
                state['phase'] = 'convert'
                save(state)
            if (dst / tag).read_text() != state['generation']:
                raise ValueError('staging generation differs')
            with offline_lock(dst):
                if state['phase'] == 'convert':
                    helper = Path(__file__).resolve().parents[2] / 'packages/agent/scripts/convert-board.mjs'
                    output = subprocess.check_output(['node', helper, dst, args.direction, state['generation']], pass_fds=(guard.fileno(),))
                    state['result'] = json.loads(output)
                    for base, _, files in os.walk(dst, topdown=False):
                        for name in files:
                            path = Path(base, name)
                            if not path.is_symlink():
                                with path.open('rb') as f:
                                    os.fsync(f.fileno())
                        sync_dir(base)
                    state['stageHash'], state['stageBytes'] = manifest(dst)
                    state['phase'] = 'verified'
                    save(state)
                if manifest(dst)[0] != state['stageHash'] or manifest(src)[0] != state['sourceHash']:
                    raise ValueError('source or verified staging root changed')
                if args.activate:
                    exchange(src, dst)
                    state['phase'] = 'switched'
                    save(state)
                print(json.dumps(state))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('direction', choices=['up', 'down'])
    parser.add_argument('--root', required=True, type=Path)
    parser.add_argument('--stage', required=True, type=Path)
    parser.add_argument('--resume', action='store_true')
    parser.add_argument('--activate', action='store_true', help='exchange the verified stage and source, keeping the former authority as a backup')
    run(parser.parse_args())
