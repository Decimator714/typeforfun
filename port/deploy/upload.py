"""Stage and upload the site files to the bucket made by Terraform, then refresh CloudFront.
    python upload.py            (reads bucket and distribution from `terraform output`)
    python upload.py --dry      (stage and list only)
Only files the port loads are published: no installer programs, Microsoft DLLs, local INI files or score file."""
import gzip, json, os, shutil, subprocess, sys
HERE = os.path.dirname(os.path.abspath(__file__))
PORT = os.path.dirname(HERE)
GAME = os.path.join(PORT, '..', 'native', 'tff')
STAGE = os.path.join(HERE, '.build', 'site')
SKIP_NAMES = {'ISHIELD.EXE', '_ISDEL.EXE', '_ISUSER3.DLL', '_SETUP.DLL', '_SETUP32.DLL', 'SETUP.BMP', 'SETUP.INI',      # installer
              'MSACM.DLL', 'MSVCRT40.DLL', 'OLE2NLS.DLL',                                                              # Microsoft redistributables (unused)
              'WING32.DLL', 'TFF.INI', 'TFF32.INI', 'TTLOPENI.LST', 'USER.TXT', 'DESKTOP.INI'}                         # local shim, local paths, local scores
SKIP_EXT = {'.SFK', '.LOK', '.TMP'}
TYPES = {'.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json'}
GZIP = {'.html', '.js', '.json'}      # CloudFront will not compress files over 10 MB itself, and the program is 12 MB


def stage():
    shutil.rmtree(STAGE, ignore_errors=True)
    plan = []                                                      # (source, key)
    for n in os.listdir(os.path.join(PORT, 'web')): plan.append((os.path.join(PORT, 'web', n), n))
    for n in ('core.js', 'kernel32.js', 'gdi32.js', 'user32.js', 'misc.js', 'winmm.js'): plan.append((os.path.join(PORT, 'rt', n), 'rt/' + n))
    plan.append((os.path.join(PORT, 'build', 'tff32.code.js'), 'build/tff32.code.js'))
    manifest = []
    for root, _, names in os.walk(GAME):
        for n in sorted(names):
            if n.upper() in SKIP_NAMES or os.path.splitext(n)[1].upper() in SKIP_EXT: continue
            full = os.path.join(root, n); rel = os.path.relpath(full, GAME).replace(os.sep, '/')
            manifest.append([rel, os.path.getsize(full)]); plan.append((full, 'game/' + rel))
    os.makedirs(STAGE, exist_ok=True)
    with open(os.path.join(STAGE, 'manifest.json'), 'w') as f: json.dump(manifest, f)
    plan.append((os.path.join(STAGE, 'manifest.json'), 'manifest.json'))
    out = []
    for src, key in plan:
        dst = os.path.join(STAGE, 'gz' if os.path.splitext(key)[1] in GZIP else 'raw', *key.split('/'))
        os.makedirs(os.path.dirname(dst), exist_ok=True)
        if os.path.splitext(key)[1] in GZIP:
            with open(src, 'rb') as a, gzip.GzipFile(dst, 'wb', 9, mtime=0) as b: shutil.copyfileobj(a, b)
        else: shutil.copyfile(src, dst)
        out.append((dst, key))
    os.remove(os.path.join(STAGE, 'manifest.json'))
    return out


def tf(name): return subprocess.run(['terraform', 'output', '-raw', name], cwd=HERE, capture_output=True, text=True, check=True).stdout.strip()


def main():
    files = stage()
    total = sum(os.path.getsize(p) for p, _ in files)
    print('%d files, %.1f MB staged' % (len(files), total / 1e6))
    if '--dry' in sys.argv:
        for _, k in files: print(' ', k)
        return
    bucket, dist = tf('bucket'), tf('distribution_id')
    raw, gz = os.path.join(STAGE, 'raw'), os.path.join(STAGE, 'gz')
    run = lambda *a: subprocess.run(['aws', *a], check=True)
    run('s3', 'sync', raw, 's3://' + bucket, '--delete', '--exclude', '*.html', '--exclude', '*.js', '--exclude', '*.json', '--cache-control', 'public, max-age=300', '--only-show-errors')
    run('s3', 'cp', os.path.join(raw, 'favicon.ico'), 's3://' + bucket + '/favicon.ico', '--content-type', 'image/x-icon', '--cache-control', 'public, max-age=300', '--only-show-errors')
    for ext, ctype in TYPES.items():
        run('s3', 'cp', gz, 's3://' + bucket, '--recursive', '--exclude', '*', '--include', '*' + ext, '--content-type', ctype, '--content-encoding', 'gzip', '--cache-control', 'public, max-age=300', '--only-show-errors')
    run('cloudfront', 'create-invalidation', '--distribution-id', dist, '--paths', '/*', '--query', 'Invalidation.Status', '--output', 'text')
    print('uploaded to', bucket)


if __name__ == '__main__': main()
