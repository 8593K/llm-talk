# LLM Talk 插件环境安装脚本
# 用法：在插件目录下跑  powershell -ExecutionPolicy Bypass -File scripts\setup.ps1
# 作用：建插件自己的 .venv，装 requirements.txt 里的依赖，检查并创建 bridge.json

$ErrorActionPreference = "Stop"

# 落盘日志：把脚本完整输出写到 scripts\setup-last.log，方便定位报错（不用看 DSH 截断的提示）
Start-Transcript -Path (Join-Path $PSScriptRoot "setup-last.log") -Force

# 检查管理员权限：没有就提示并退出（语音环全局热键要管理员权限跑 DSH）
$identity = [System.Security.Principal.WindowsIdentity]::GetCurrent()
$principal = New-Object System.Security.Principal.WindowsPrincipal($identity)
if (-not $principal.IsInRole([System.Security.Principal.WindowsBuiltInRole]::Administrator)) {
    Write-Host "需要管理员权限：请用管理员 PowerShell 跑这个脚本（语音环全局热键要管理员权限）。"
    exit 1
}

$root = Split-Path -Parent $PSScriptRoot
# pip 临时目录指向系统 %TEMP%，别在插件目录里留 pip-* 文件夹
$env:TMP = $env:TEMP
$env:TMPDIR = $env:TEMP
$venv = Join-Path $root ".venv"
$py = Join-Path $venv "Scripts\python.exe"
$cacheDir = Join-Path $root ".cache"

# 桥文件路径：先读 config.json 的 bridgeFile，留空才用默认（用户在设置里改）
$configFile = Join-Path $root "config.json"
$bridgeFile = ""
if (Test-Path $configFile) {
    try {
        $cfg = Get-Content $configFile -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($cfg.bridgeFile) {
            $bf = ([string]$cfg.bridgeFile).Trim()
            if ($bf) {
                # 纯名字（没路径分隔符）= world 名，补成完整路径；已是路径就照用
                if ($bf -notmatch '[\\/]') { $bf = Join-Path $env:USERPROFILE ".dsh\worlds\$bf\bridge.json" }
                $bridgeFile = $bf
            }
        }
    } catch { }
}
if (-not $bridgeFile) {
    # 留空 = 默认路径，用户可在 config.json 的 bridgeFile 里改成自己的家地址
    $bridgeFile = Join-Path $env:USERPROFILE ".dsh\worlds\default\bridge.json"
}
if (-not (Test-Path $venv)) {
    Write-Host "创建 venv: $venv"
    python -m venv $venv
} else {
    Write-Host "venv 已存在: $venv"
}

# 创建 .cache 目录（HF_HOME 模型缓存）
if (-not (Test-Path $cacheDir)) {
    Write-Host "创建 .cache: $cacheDir"
    New-Item -ItemType Directory -Path $cacheDir -Force | Out-Null
} else {
    Write-Host ".cache 已存在: $cacheDir"
}

Write-Host "安装 Python 依赖..."
& $py -m pip install -r (Join-Path $root "requirements.txt")

Write-Host "安装 Node.js 依赖..."
Push-Location $root
try {
    npm install
} finally {
    Pop-Location
}

# 检查 bridge.json，没有就创建默认配置
if (-not (Test-Path $bridgeFile)) {
    Write-Host "创建 bridge.json: $bridgeFile"
    $bridgeDir = Split-Path -Parent $bridgeFile
    if (-not (Test-Path $bridgeDir)) { New-Item -ItemType Directory -Path $bridgeDir -Force | Out-Null }
    @{
        origin = "http://127.0.0.1:54680"
        sayPath = "/api/say"
    } | ConvertTo-Json | Set-Content -Path $bridgeFile -Encoding UTF8
} else {
    Write-Host "bridge.json 已存在: $bridgeFile"
}

# 检查 config.json，没有就创建默认配置
$configFile = Join-Path $root "config.json"
if (-not (Test-Path $configFile)) {
    Write-Host "创建 config.json: $configFile"
    @{
        bridgeFile = ""
        exitCommand = "停"
        asrPort = 52000
        speechExe = ""
        pythonPath = ""
    } | ConvertTo-Json | Set-Content -Path $configFile -Encoding UTF8
} else {
    Write-Host "config.json 已存在: $configFile"
}

Write-Host ""
Write-Host "完成。插件默认用这个 venv："
Write-Host "  $py"
Write-Host "如需改路径，在 cordis 配置里设 pythonPath。"

Stop-Transcript