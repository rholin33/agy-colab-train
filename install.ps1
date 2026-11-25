# install.ps1 -- Install agy-colab-train into Antigravity (%USERPROFILE%\.gemini\config\plugins\colab-train)
# (ASCII only: PowerShell 5 reads BOM-less .ps1 as ANSI.)
#
# Usage:
#   .\install.ps1 -ProjectId <YOUR_GCP_PROJECT_ID>
#   .\install.ps1 -ProjectId <YOUR_GCP_PROJECT_ID> -Force

param(
  [Parameter(Mandatory = $true)]
  [string]$ProjectId,
  [switch]$Force
)

$ErrorActionPreference = 'Stop'
$repoDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$pluginDir = Join-Path $env:USERPROFILE ".gemini\config\plugins\colab-train"

$nodeExe = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $nodeExe) { $nodeExe = "C:\Program Files\nodejs\node.exe" }
if (-not (Test-Path $nodeExe)) { throw "node.exe not found. Please install Node.js 18+." }

$gcloud = (Get-Command gcloud.cmd -ErrorAction SilentlyContinue).Source
if (-not $gcloud) {
  $gcloud = @(
    "C:\Program Files (x86)\Google\Cloud SDK\google-cloud-sdk\bin\gcloud.cmd",
    "C:\Program Files\Google\Cloud SDK\google-cloud-sdk\bin\gcloud.cmd",
    "$env:LOCALAPPDATA\Google\Cloud SDK\google-cloud-sdk\bin\gcloud.cmd"
  ) | Where-Object { Test-Path $_ } | Select-Object -First 1
}
if (-not $gcloud) { throw "gcloud.cmd not found. Please install Google Cloud SDK." }

Write-Host "[1/3] Installing plugin files into $pluginDir ..." -ForegroundColor Cyan
New-Item -ItemType Directory -Force -Path $pluginDir, "$pluginDir\skills\colab-train", "$pluginDir\tools" | Out-Null

Copy-Item -Force (Join-Path $repoDir "plugin.json") (Join-Path $pluginDir "plugin.json")
Copy-Item -Force (Join-Path $repoDir "skills\colab-train\SKILL.md") (Join-Path $pluginDir "skills\colab-train\SKILL.md")
Copy-Item -Force (Join-Path $repoDir "tools\colab_client.mjs") (Join-Path $pluginDir "tools\colab_client.mjs")
Copy-Item -Force (Join-Path $repoDir "tools\colab_drive_helper.py") (Join-Path $pluginDir "tools\colab_drive_helper.py")
Copy-Item -Force (Join-Path $repoDir "tools\colab-mcp-server.mjs") (Join-Path $pluginDir "tools\colab-mcp-server.mjs")

$mcpPath = Join-Path $pluginDir "mcp_config.json"
if ((Test-Path $mcpPath) -and -not $Force) {
  Write-Host "[2/3] Existing mcp_config.json found; skipping overwrite (pass -Force to regenerate)." -ForegroundColor Yellow
} else {
  Write-Host "[2/3] Generating mcp_config.json for project '$ProjectId' ..." -ForegroundColor Cyan
  $cfg = [pscustomobject]@{
    mcpServers = [pscustomobject]@{
      colab_train = [pscustomobject]@{
        command = $nodeExe
        args = @((Join-Path $pluginDir "tools\colab-mcp-server.mjs"))
        env = [pscustomobject]@{
          COLAB_PROJECT = $ProjectId
          GCLOUD_CMD = $gcloud
        }
      }
    }
  }
  $json = ($cfg | ConvertTo-Json -Depth 10) + "`n"
  [System.IO.File]::WriteAllText($mcpPath, $json, (New-Object System.Text.UTF8Encoding $false))
}

Write-Host "[3/3] Done! Restart Antigravity or reload plugins to load 'colab-train'." -ForegroundColor Green
