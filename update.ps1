<#
.SYNOPSIS
  japan-seasons-tagged.json からサイトのデータを作り直して公開する。
.EXAMPLE
  .\update.ps1                     # 既定の入力 (..\Vali\output\japan-seasons-tagged.json) で更新して push
  .\update.ps1 -Source D:\x.json   # 入力ファイルを指定
  .\update.ps1 -NoPush             # 変換とコミットのみ（push しない）
#>
param(
  [string]$Source = (Join-Path $PSScriptRoot '..\Vali\output\japan-seasons-tagged.json'),
  [switch]$NoPush
)
$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot
$env:PYTHONIOENCODING = 'utf-8'

python scripts/build_data.py $Source
if ($LASTEXITCODE -ne 0) { throw 'データ変換に失敗しました' }

git add docs/data
git diff --cached --quiet
if ($LASTEXITCODE -eq 0) { Write-Host '変更はありません（データは最新です）'; exit 0 }

$created = (Get-Content docs/data/meta.json -Raw -Encoding UTF8 | ConvertFrom-Json).sourceCreatedAt.Substring(0, 10)
git commit -m "data: $created 作成のデータに更新"
if ($LASTEXITCODE -ne 0) { throw 'コミットに失敗しました' }

if ($NoPush) { Write-Host 'コミットしました（push はしていません）'; exit 0 }
git push
if ($LASTEXITCODE -ne 0) { throw 'push に失敗しました' }
Write-Host '公開しました。1〜2 分で https://akkiira723.github.io/japan-coverage-check/ に反映されます'
