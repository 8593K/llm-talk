# llm-talk 一键安装脚本
# 用法：在插件目录下跑  powershell -ExecutionPolicy Bypass -File scripts\install.ps1
# 作用：一条命令做完所有配置——建 venv、装依赖、检测 speech/桥、装进 DSH
# 测试模式：加 -TestOnly 跳过 Python 环境，只测连通性+装插件

param(
    [switch]$TestOnly
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
$venv = Join-Path $root ".venv"
$ok = @()
$warn = @()

# ── 辅助函数：检测 GitHub 连通性 ──
function Test-GithubConnectivity {
    Write-Host "  检测 GitHub 连通性..."
    $testUrl = "https://github.com"
    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    try {
        Invoke-WebRequest -Uri $testUrl -UseBasicParsing -TimeoutSec 5 | Out-Null
        $sw.Stop()
        $elapsed = $sw.ElapsedMilliseconds
        if ($elapsed -lt 3000) {
            Write-Host "  GitHub 连接快（${elapsed}ms）"
            return $true
        } else {
            Write-Host "  GitHub 连接慢（${elapsed}ms），推荐用镜像源"
            return $false
        }
    } catch {
        Write-Host "  GitHub 连接失败，推荐用镜像源"
        return $false
    }
}

# ── 辅助函数：检测下载速度 ──
function Test-DownloadSpeed {
    param([string]$Url, [string]$OutputPath)
    Write-Host "  检测下载速度..."
    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    try {
        Invoke-WebRequest -Uri $Url -OutFile $OutputPath -UseBasicParsing -TimeoutSec 60
        $sw.Stop()
        $elapsed = $sw.Elapsed.TotalSeconds
        $fileSize = (Get-Item $OutputPath).Length
        $speedMBps = [math]::Round($fileSize / 1MB / $elapsed, 2)
        Write-Host "  下载速度：${speedMBps} MB/s（${elapsed}s 下载 $([math]::Round($fileSize/1MB, 2)) MB）"
        if ($speedMBps -lt 0.5) {
            Write-Host "  下载速度慢（<0.5 MB/s），建议用户自己下载"
            return $false
        } else {
            return $true
        }
    } catch {
        Write-Host "  下载失败：$_"
        return $false
    }
}

Write-Host "=== llm-talk 一键安装 ===" -ForegroundColor Cyan
if ($TestOnly) {
    Write-Host "  测试模式：跳过 Python 环境，只测连通性+装插件" -ForegroundColor Cyan
}

# ── 1. Python + Node.js 环境 ──
if (-not $TestOnly) {
    Write-Host "`n[1/4] Python + Node.js 环境" -ForegroundColor Yellow
    $py = Get-Command python -ErrorAction SilentlyContinue
    if (-not $py) {
        $warn += "没找到 python，先装 Python 3.9+（https://www.python.org/downloads/），装完重跑这个脚本"
    } else {
        $ver = & $py.Source --version 2>&1
        Write-Host "  $ver"
        if (-not (Test-Path $venv)) {
            Write-Host "  创建 venv..."
            & $py.Source -m venv $venv
        }
        $venvPy = Join-Path $venv "Scripts\python.exe"
        Write-Host "  安装 Python 依赖（numpy / sounddevice / httpx / pynput / edge-tts）..."
        & $venvPy -m pip install --upgrade pip --quiet
        & $venvPy -m pip install -r (Join-Path $root "requirements.txt") --quiet
        $ok += "Python 环境 + 依赖装好"
    }
    # Node.js 依赖（ws，edge-tts 用）
    $node = Get-Command node -ErrorAction SilentlyContinue
    if (-not $node) {
        $warn += "没找到 node，先装 Node.js 22+（https://nodejs.org/），装完重跑这个脚本"
    } else {
        Write-Host "  安装 Node.js 依赖（ws）..."
        Push-Location $root
        try {
            npm install --silent
        } finally {
            Pop-Location
        }
        $ok += "Node.js 依赖装好"
    }
} else {
    Write-Host "`n[1/4] Python + Node.js 环境（测试模式跳过）" -ForegroundColor Yellow
    $ok += "环境跳过（测试模式）"
}

# ── 2. speech.cpp ASR 检测 ──
Write-Host "`n[2/4] speech.cpp ASR" -ForegroundColor Yellow
$speechDefault = Join-Path $env:LOCALAPPDATA "Programs\speech.cpp\current\speech.exe"
if (Test-Path $speechDefault) {
    $ok += "speech.exe 已就位（$speechDefault）"
} else {
    Write-Host "  speech.exe 没找到，自动安装..."
    $speechDir = Join-Path $env:LOCALAPPDATA "Programs\speech.cpp\current"
    New-Item -ItemType Directory -Path $speechDir -Force | Out-Null
    # 检测 GitHub 连通性，决定用官方源还是镜像
    $githubReachable = Test-GithubConnectivity
    if ($githubReachable) {
        $releaseUrl = "https://github.com/ggerganov/speech.cpp/releases/download/v0.1.0/speech-windows-x64.zip"
    } else {
        Write-Host "  GitHub 连接慢，用镜像源..."
        $releaseUrl = "https://ghproxy.com/https://github.com/ggerganov/speech.cpp/releases/download/v0.1.0/speech-windows-x64.zip"
    }
    $zipPath = Join-Path $env:TEMP "speech-windows-x64.zip"
    try {
        $downloadOk = Test-DownloadSpeed -Url $releaseUrl -OutputPath $zipPath
        if ($downloadOk) {
            Expand-Archive -Path $zipPath -DestinationPath $speechDir -Force
            Remove-Item $zipPath
            $ok += "speech.exe 自动安装完成（$speechDefault）"
        } else {
            $warn += "下载速度慢，建议用户自己下载 speech.cpp。命令：`n  Invoke-WebRequest -Uri '$releaseUrl' -OutFile '$zipPath'`n  Expand-Archive -Path '$zipPath' -DestinationPath '$speechDir' -Force"
        }
    } catch {
        $warn += "speech.exe 自动安装失败（$_）。手动装法：从 speech.cpp 的 GitHub 仓库下载 exe 放到 $speechDir，或在 config.json 的 speechExe 填路径"
    }
}

# ── 3. dsh-world 桥检测 ──
Write-Host "`n[3/4] dsh-world 桥" -ForegroundColor Yellow
# 桥文件路径：先读 config.json 的 bridgeFile，留空才用默认（用户在设置里改）
$configFile = Join-Path $root "config.json"
$bridgeDefault = ""
if (Test-Path $configFile) {
    try {
        $cfg = Get-Content $configFile -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($cfg.bridgeFile) { $bridgeDefault = $cfg.bridgeFile }
    } catch { }
}
if (-not $bridgeDefault) {
    # 留空 = 默认路径，用户可在 config.json 的 bridgeFile 里改成自己的家地址
    $bridgeDefault = Join-Path (Join-Path $env:USERPROFILE ".dsh") "worlds\default\bridge.json"
}
if (Test-Path $bridgeDefault) {
    $ok += "bridge.json 已就位（$bridgeDefault）"
} else {
    Write-Host "  bridge.json 没找到，自动创建..."
    $bridgeDir = Split-Path -Parent $bridgeDefault
    New-Item -ItemType Directory -Path $bridgeDir -Force | Out-Null
    # 创建默认桥配置（家会话用 speak_generation 回话）
    $bridgeConfig = @{
        origin = "http://127.0.0.1:54680"
        sayPath = "/api/say"
    } | ConvertTo-Json
    Set-Content -Path $bridgeDefault -Value $bridgeConfig -Encoding UTF8
    $ok += "bridge.json 自动创建完成（$bridgeDefault）"
}

# ── 4. 装进 DSH ──
Write-Host "`n[4/4] 装进 DSH" -ForegroundColor Yellow
$dshProjects = if ($env:DSH_PROJECTS) { $env:DSH_PROJECTS } else { (Resolve-Path (Join-Path $root "..")).Path }
if (-not (Test-Path $dshProjects)) {
    $warn += "DSH projects 目录不在 $dshProjects，手动把本文件夹复制过去"
} else {
    $dst = Join-Path $dshProjects "llm-talk"
    if ($root -ne $dst) {
        Write-Host "  复制到 $dst ..."
        Copy-Item $root $dst -Recurse -Force -ErrorAction SilentlyContinue
        $ok += "已复制到 $dst"
    } else {
        $ok += "已在 DSH projects 目录里"
    }
    $ok += "最后一步：在 DSH 设置里启用 llm-talk 插件，重启 DSH"
}

# ── 汇总 ──
Write-Host "`n=== 完成 ===" -ForegroundColor Green
foreach ($m in $ok)   { Write-Host "  [OK]   $m" -ForegroundColor Green }
foreach ($m in $warn) { Write-Host "  [注意] $m" -ForegroundColor Yellow }
Write-Host "`n装好后喊一声「开语音」就能用：F9 切录音，F10 退出"
