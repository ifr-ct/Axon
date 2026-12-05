# Windows x64 single-file build; pywebview/pythonnet ship their own PyInstaller hooks.
from pathlib import Path

root = Path(SPECPATH)
analysis = Analysis(
    [str(root / 'main.py')],
    pathex=[str(root)],
    binaries=[],
    datas=[(str(root / 'web'), 'web')],
    hiddenimports=['serial', 'serial.tools.list_ports'],
    hookspath=[],
    runtime_hooks=[],
    excludes=['webview.platforms.qt', 'webview.platforms.gtk', 'webview.platforms.cocoa',
              'webview.platforms.android', 'webview.platforms.cef'],
    noarchive=False,
)
archive = PYZ(analysis.pure)
exe = EXE(
    archive,
    analysis.scripts,
    analysis.binaries,
    analysis.datas,
    [],
    name='Axon',
    icon=str(root / 'web' / 'axon.ico'),
    version=str(root / 'version_info.txt'),
    debug=False,
    strip=False,
    upx=False,
    console=False,
    disable_windowed_traceback=False,
)
