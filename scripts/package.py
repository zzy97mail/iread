"""Package prebuilt amd64 servers from release/. Run with Python 3.11+ at repo root."""
# SPDX-License-Identifier: AGPL-3.0-only
from hashlib import sha256
from io import BytesIO
from pathlib import Path
from tarfile import TarInfo, open as tar_open
from zipfile import ZipFile, ZIP_DEFLATED
import json
import subprocess

root = Path(__file__).resolve().parent.parent
out = root / 'release'
version = json.loads((root / 'web/package.json').read_text(encoding='utf-8-sig'))['version']
exe = out / 'iread-windows-amd64.exe'
elf = out / 'iread-linux-amd64'
src = out / f'iread-{version}-source.zip'
windows = out / f'iread-{version}-windows-amd64.zip'
deb = out / f'iread-server_{version}_amd64.deb'


def tool(*args):
    return subprocess.check_output(args, cwd=root / 'server', text=True, encoding='utf8')


def notices():
    parts = ['iRead: GNU AGPL-3.0-only. Third-party components retain their own terms.']
    modules = {name: root / 'web/node_modules' / name for name in ['react', 'react-dom', 'scheduler', 'dexie']}
    modules['foliate-js'] = root / 'web/public/foliate'
    modules['Go'] = Path(tool('go', 'env', 'GOROOT').strip())
    deps = tool('go', 'list', '-deps', '-f', '{{if .Module}}{{.Module.Path}}|{{.Module.Dir}}{{end}}', '.')
    for row in sorted(set(deps.splitlines())):
        if '|' not in row or row.startswith('iread/server|'):
            continue
        name, folder = row.split('|', 1)
        modules[name] = Path(folder)
    for name, folder in modules.items():
        licenses = sorted(p for p in folder.iterdir() if p.is_file() and p.name.upper().startswith(('COPYING', 'LICENSE', 'NOTICE')))
        if not licenses:
            print('Review license manually:', name)
        for path in licenses:
            parts.append(f'\n--- {name}: {path.name} ---\n' + path.read_text(encoding='utf8', errors='replace'))
    parts.append('PDF.js: Copyright Mozilla Foundation, Apache License 2.0. See bundled source headers.')
    for path in sorted((modules['foliate-js'] / 'vendor/pdfjs').glob('*/LICENSE*')):
        parts.append(f'\n--- PDF.js {path.parent.name}: {path.name} ---\n' + path.read_text(encoding='utf8', errors='replace'))
    return '\n'.join(parts).encode()


def tar_bytes(files):
    dest = BytesIO()
    with tar_open(fileobj=dest, mode='w:gz') as archive:
        for name, (content, mode) in files.items():
            member = TarInfo(name)
            member.mode = mode
            member.size = len(content)
            archive.addfile(member, BytesIO(content))
    return dest.getvalue()


def ar_bytes(members):
    dest = BytesIO(b'')
    dest.write(b'!<arch>\n')
    for name, data in members.items():
        header = f'{name:<16}{0:<12}{0:<6}{0:<6}{"100644":<8}{len(data):<10}`\n'.encode()
        assert len(header) == 60
        dest.write(header + data + (b'\n' if len(data) % 2 else b''))
    return dest.getvalue()


def verify_deb():
    data = BytesIO(deb.read_bytes())
    assert data.read(8) == b'!<arch>\n'
    for name in ['debian-binary', 'control.tar.gz', 'data.tar.gz']:
        header = data.read(60)
        assert header[:16].decode().strip() == name and header[-2:] == b'`\n'
        length = int(header[48:58])
        block = data.read(length)
        if length % 2:
            assert data.read(1) == b'\n'
        if name == 'debian-binary':
            assert block == b'2.0\n'
            continue
        with tar_open(fileobj=BytesIO(block), mode='r:gz') as archive:
            if name == 'control.tar.gz':
                assert archive.extractfile('./control').read() == control
            else:
                entry = archive.getmember('./usr/bin/iread-server')
                assert entry.mode == 0o755 and archive.extractfile(entry).read() == elf.read_bytes()
    assert data.read() == b''


if __name__ == '__main__':
    assert elf.read_bytes()[:5] == b'\x7fELF\x02' and exe.read_bytes()[:2] == b'MZ'
    for binary, platform in [(exe, 'windows'), (elf, 'linux')]:
        info = tool('go', 'version', '-m', str(binary))
        assert f'GOOS={platform}' in info and 'GOARCH=amd64' in info and 'CGO_ENABLED=0' in info
    docs = {name: (root / name).read_bytes() for name in ['README.md', 'LICENSE']}
    docs['THIRD-PARTY.txt'] = notices()
    with ZipFile(src, 'w', ZIP_DEFLATED) as z:
        for name, data in docs.items():
            z.writestr(name, data)
        for name in ['Dockerfile', 'docker-compose.yml', '.dockerignore', 'scripts/backup.sh', 'scripts/restore.sh']:
            path = root / name
            if path.is_file(): z.write(path, path.relative_to(root).as_posix())
        for pattern in ['scripts/package.py', 'scripts/format-fixtures.py', 'scripts/Start-iRead.cmd', 'docs/*.md', 'server/*.go', 'server/go.mod',
                        'server/go.sum', 'web/src/**/*', 'web/public/**/*', 'web/fixtures/*', 'web/*.mjs',
                        'web/.npmrc', 'web/worker.js', 'web/index.html', 'web/tsconfig.json', 'web/vite.config.ts',
                        'web/package.json', 'web/pnpm-lock.yaml']:
            for path in sorted(root.glob(pattern)):
                if path.is_file() and not path.is_symlink():
                    z.write(path, path.relative_to(root).as_posix())
    with ZipFile(windows, 'w', ZIP_DEFLATED) as z:
        for name, data in docs.items():
            z.writestr(name, data)
        z.write(exe, exe.name)
        z.writestr('Start-iRead.cmd', (root / 'scripts/Start-iRead.cmd').read_text().replace('\n', '\r\n'))
    for archive in [windows, src]:
        with ZipFile(archive) as z:
            assert z.testzip() is None
            if archive == windows:
                assert z.read(exe.name) == exe.read_bytes()
            else:
                required = {'web/public/foliate/view.js', 'server/main.go', 'web/pnpm-lock.yaml', 'web/src/BookSearch.tsx',
                            'web/src/lib/textAnchors.ts', 'web/fixtures/lamp.pdf', 'web/test-browser.mjs', 'web/worker.js'}
                assert required.issubset(z.namelist())
    files = {'./usr/bin/iread-server': (elf.read_bytes(), 0o755)}
    for name, data in docs.items():
        files['./usr/share/doc/iread-server/' + ('copyright' if name == 'LICENSE' else name)] = (data, 0o644)
    size = sum((len(data) + 1023) // 1024 for data, _ in files.values())
    control = (f'Package: iread-server\nVersion: {version}\nArchitecture: amd64\nSection: web\nPriority: optional\n'
               f'Installed-Size: {size}\nMaintainer: iRead contributors <iread@example.invalid>\n'
               'Description: Self-hosted iRead server with embedded web reader\n'
               ' Start iread-server as an unprivileged user. No system service is enabled.\n').encode()
    deb.write_bytes(ar_bytes({'debian-binary': b'2.0\n', 'control.tar.gz': tar_bytes({'./control': (control, 0o644)}),
                              'data.tar.gz': tar_bytes(files)}))
    verify_deb()
    lines = [f'{sha256(path.read_bytes()).hexdigest()}  {path.name}\n' for path in [src, windows, deb, elf, exe]]
    (out / 'SHA256SUMS').write_text(''.join(lines), encoding='ascii', newline='\n')
    print('Archive and binary checks passed.\n' + ''.join(lines))
