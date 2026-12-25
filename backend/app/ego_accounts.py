import json
import shutil
import subprocess
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Lock

from fastapi import HTTPException

from .services import DATA

ROOT = Path(__file__).resolve().parents[2]
PROFILE_FILE = DATA / 'ego-account-profiles.json'
LOCK = Lock()
PUBLISH_WORKER_REVISION = "7"


def ego_cli():
    executable = shutil.which('ego-browser.exe') or shutil.which('ego-browser')
    if not executable:
        path = Path.home() / '.local/share/ego/active_version_dir/ego-browser.exe'
        if path.is_file():
            executable = str(path)
    if not executable:
        raise HTTPException(503, '找不到 ego lite，请启动 ego lite 后重试。')
    return executable


def ego_run(args, timeout=35):
    try:
        result = subprocess.run([ego_cli(), *args], capture_output=True, text=True,
                                encoding='utf-8', errors='replace', timeout=timeout,
                                creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
    except (OSError, subprocess.TimeoutExpired) as error:
        raise HTTPException(503, 'ego lite 未响应，请检查是否正在运行。') from error
    return result


def ego_profile(key):
    if not key:
        return 'Default'
    profiles = json.loads(PROFILE_FILE.read_text(encoding='utf-8')) if PROFILE_FILE.exists() else {}
    if key in profiles:
        return profiles[key]
    legacy = DATA / 'browser-accounts' / key
    if (legacy / 'Default').is_dir():
        profile = import_profile(legacy)
    # An independent empty import creates a real Chromium profile, with its own cookie jar.
    elif '__spare__' in profiles:
        profile = profiles.pop('__spare__')
    else:
        with TemporaryDirectory(prefix='ego-profile-', dir=DATA) as directory:
            source = Path(directory)
            (source / 'Default').mkdir()
            (source / 'Local State').write_text(json.dumps({'profile': {'info_cache': {'Default': {'name': 'Workbench account'}}, 'last_used': 'Default'}}), encoding='utf-8')
            (source / 'Default/Preferences').write_text('{"profile":{"name":"Workbench account"}}', encoding='utf-8')
            profile = import_profile(source)
    if profile == 'Default' or profile in profiles.values():
        raise HTTPException(409, 'ego lite 浏览器配置已被其他账号使用。')
    profiles[key] = profile
    temporary = PROFILE_FILE.with_suffix('.tmp')
    temporary.write_text(json.dumps(profiles, ensure_ascii=False, indent=2), encoding='utf-8')
    temporary.replace(PROFILE_FILE)
    return profile


def import_profile(source):
    result = ego_run(['import', '--browser', 'chrome', '--data-path', str(source), '--profile', 'Default', '--no-default'], 60)
    try:
        imported = json.loads((result.stdout.strip() or result.stderr.strip()))
        profile, = imported['new_profile_dirs']
        if result.returncode or not imported['success']:
            raise ValueError()
    except (ValueError, KeyError, TypeError):
        raise HTTPException(503, '无法创建独立 ego lite 账号配置，请检查浏览器。')
    return profile


def open_ego_account(key, port, destination, studio='', contact_url='', background=False):
    with LOCK:
        profile = ego_profile(key)
        config = {'key': key, 'profile': profile, 'origin': f'http://127.0.0.1:{port}',
                  'destination': destination, 'studio': studio, 'contact': contact_url,
                  'background': background,
                  'powershell': shutil.which('powershell.exe'),
                  'publishRevision': int(PUBLISH_WORKER_REVISION),
                  'version': json.loads((ROOT / 'browser-extension/extension/manifest.json').read_text(encoding='utf-8'))['version']}
        script = (ROOT / 'scripts/open-account-ego.mjs').as_uri()
        result = ego_run(['nodejs', '-e', f'globalThis.workbenchAccountConfig={json.dumps(config, ensure_ascii=False)}; await import({json.dumps(script)})'], 40)
        output = result.stdout + '\n' + result.stderr
        if 'WORKBENCH_EGO_READY' in output and not result.returncode:
            return 'WORKBENCH_EGO_FOREGROUND' in output
        if 'WORKBENCH_EGO_MISSING_PROFILE' in output:
            raise HTTPException(409, '绑定的 ego lite 账号配置不存在，请恢复该浏览器配置。')
        if 'WORKBENCH_EGO_ACCOUNT_IN_USE' in output:
            raise HTTPException(409, '账号窗口正在由用户操作或有浏览器提示，请处理窗口提示后重试同步。')
        with (DATA / 'account-browser.log').open('a', encoding='utf-8') as log:
            log.write(output[-3000:] + '\n')
        if 'WORKBENCH_EGO_INSTALL_FAILED' in output:
            raise HTTPException(503, '同步助手自动安装未完成。请关闭遗留的扩展安装对话框，然后点击此账号的「打开检查」重试。')
        if 'WORKBENCH_EGO_UPGRADE_FAILED' in output:
            raise HTTPException(503, '同步助手未完成升级或未接入新版队列。请在账号管理打开检查，再重试同步。')
        raise HTTPException(503, 'ego lite 同步助手未连接，请检查对应账号配置后重试。')


def run_ego_maintenance(key, port, collect_metrics, task_ids, *, allow_reload=True):
    with LOCK:
        if key:
            profiles = json.loads(PROFILE_FILE.read_text(encoding='utf-8')) if PROFILE_FILE.exists() else {}
            profile = profiles.get(key)
        else:
            profile = 'Default'
    if not profile:
        raise HTTPException(409, '请先在账号管理打开此账号，完成同步助手连接。')
    config = {
        'key': key, 'profile': profile, 'origin': f'http://127.0.0.1:{port}',
        'collectMetrics': collect_metrics, 'taskIds': task_ids, 'allowReload': allow_reload,
        'version': json.loads((ROOT / 'browser-extension/extension/manifest.json').read_text(encoding='utf-8'))['version'],
    }
    script = (ROOT / 'scripts/creator-maintenance-ego.mjs').as_uri()
    result = ego_run(['nodejs', '-e', f'globalThis.workbenchMaintenanceConfig={json.dumps(config)}; await import({json.dumps(script)})'], 260)
    output = result.stdout + '\n' + result.stderr
    if 'WORKBENCH_MAINTENANCE_DONE' not in output.splitlines():
        with (DATA / 'account-browser.log').open('a', encoding='utf-8') as log:
            log.write(output[-3000:] + '\n')
        raise HTTPException(503, '后台 Space 未能连接新版同步助手，请在账号管理打开对应账号检查。')
