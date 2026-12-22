param([Parameter(ValueFromRemainingArguments=$true)][string[]]$Parts)
$Text = ($Parts -join ' ').Trim()
if (-not $Text) { Write-Host 'usage: speak.bat <text>'; exit 1 }
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName PresentationCore
$node = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $node) { Write-Host 'NO_NODE'; exit 1 }
$env:SI_TEXT = $Text
$code = @'
const home = (process.env.USERPROFILE || process.env.HOME || '').replace(/\\/g, '/');
const mod = await import('file:///' + home + '/.dsh/profiles/desktop/node_modules/dsh-voice/lib/edge-tts.js');
const buf = await mod.synthesizeSpeech({text:'[pause:300ms]'+process.env.SI_TEXT, voice:'zh-CN-XiaoyiNeural', rate:'+0%', pitch:'+10Hz'});
process.stdout.write(buf.toString('base64'));
'@
$b64 = & $node --input-type=module -e $code
if (-not $b64) { Write-Host 'SYNTH_FAIL'; exit 1 }
$bytes = [Convert]::FromBase64String($b64)
# 写临时 mp3，直接 MediaPlayer 放（不走 HttpListener，沙箱里不支持）
$mp3 = Join-Path $env:TEMP ("llm_talk_speak_" + [guid]::NewGuid().ToString('N') + ".mp3")
[IO.File]::WriteAllBytes($mp3, $bytes)
$p = New-Object System.Windows.Media.MediaPlayer
$p.Open([uri]$mp3)
$deadline = (Get-Date).AddSeconds(20)
while (-not $p.NaturalDuration.HasTimeSpan -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 100 }
$p.Play()
if ($p.NaturalDuration.HasTimeSpan) { Start-Sleep -Milliseconds ([int]$p.NaturalDuration.TimeSpan.TotalMilliseconds + 800) } else { Start-Sleep -Seconds 5 }
$p.Close()
Remove-Item $mp3 -Force