# Ship the ready Seramet PRs into main, one at a time, in a fixed order.
# Run from C:\Users\USER\Desktop\seramet-connect:   powershell -ExecutionPolicy Bypass -File .seramet\ship-open-prs.ps1
# Each PR: mark ready -> sync with main -> wait for CI -> post owner approval for that exact commit -> merge.
# Every merge deploys production. Run it in the Nairobi morning (Hyperdrive's daily query cap resets at 03:00).
# Skipped automatically: conflicts, failing CI, PRs that add database migrations (need a production DB step first).
$ErrorActionPreference = "Continue"
$repo = "Xmanuel01/seramet-connect"

# Ship order (17 Dec 2026). Checked: these merge into main one after another with no conflicts.
#  314 release asset continuity first, so later deploys keep old assets for open tills
#  340 printers page save warning, 345 menu item blank price, 324 QR reliability (small, independent)
#  307 dead controls and business-day cutoff (large UI change)
#  327 delivery reliability, 326 refund approval by a different employee
#  336 kitchen/bar/prep consolidation (largest, last)
# Not shipped on purpose:
#  325, 329, 333, 334 - consolidated into #336 (would duplicate it)
#  315 - its migrations reuse 0042/0043 (already used in production); must be renumbered first
$order = @(314, 340, 345, 324, 307, 327, 326, 336)

$shipped = @(); $skipped = @()
foreach ($n in $order) {
  Write-Host "`n===== PR #$n =====" -ForegroundColor Cyan
  $prState = gh pr view $n --repo $repo --json state --jq .state
  if ($prState -ne "OPEN") { $skipped += "#${n}: not open ($prState)"; Write-Host "Skip: $prState"; continue }
  $files = gh pr view $n --repo $repo --json files --jq ".files[].path"
  if ($files | Where-Object { $_ -like "migrations/*" }) { $skipped += "#${n}: adds a migration"; Write-Host "Skip: migration"; continue }
  gh pr ready $n --repo $repo 2>$null | Out-Null
  gh pr update-branch $n --repo $repo 2>$null | Out-Null
  $state = gh pr view $n --repo $repo --json mergeable --jq .mergeable
  for ($i = 0; $state -eq "UNKNOWN" -and $i -lt 10; $i++) { Start-Sleep 6; $state = gh pr view $n --repo $repo --json mergeable --jq .mergeable }
  if ($state -ne "MERGEABLE") { $skipped += "#${n}: conflicts with main"; Write-Host "Skip: $state"; continue }
  Start-Sleep 45   # let CI register on the synced commit
  gh pr checks $n --repo $repo --watch --interval 30 | Out-Null
  $failed = gh pr checks $n --repo $repo --json name,state --jq '.[] | select(.state=="FAILURE" or .state=="ERROR" or .state=="CANCELLED") | .name'
  if ($failed) { $skipped += "#${n}: CI failed ($($failed -join ', '))"; Write-Host "Skip: CI failed: $failed" -ForegroundColor Yellow; continue }
  $sha = gh pr view $n --repo $repo --json headRefOid --jq .headRefOid
  $nonce = [guid]::NewGuid().ToString()
  $expires = (Get-Date).ToUniversalTime().AddMinutes(90).ToString("yyyy-MM-ddTHH:mm:ssZ")
  $file = ".seramet\approval-$n.txt"
  $body = "SERAMET_SOLO_RELEASE_APPROVAL_V1`n{`"commit`":`"$sha`",`"pull_request`":$n,`"scope`":`"production-promotion`",`"nonce`":`"$nonce`",`"expires_at`":`"$expires`"}`n"
  [IO.File]::WriteAllText((Join-Path (Get-Location) $file), $body)
  $cid = gh api "repos/$repo/issues/$n/comments" -F "body=@$file" --jq .id
  node scripts/solo-release-approval.mjs --pr $n --comment-id $cid --sha $sha --scope production-promotion --publish-production-status
  if ($LASTEXITCODE -ne 0) { $skipped += "#${n}: approval check failed"; continue }
  Start-Sleep 10
  gh pr merge $n --repo $repo --merge --match-head-commit $sha
  if ($LASTEXITCODE -eq 0) { $shipped += "#$n"; Write-Host "MERGED #$n" -ForegroundColor Green }
  else { $skipped += "#${n}: merge refused (open review threads or main moved)" }
}
Write-Host "`n===== RESULT =====" -ForegroundColor Cyan
Write-Host "Shipped: $($shipped -join ', ')"
Write-Host "Skipped:"; $skipped | ForEach-Object { Write-Host "  $_" }
$health = Invoke-RestMethod https://pos.seramet.co.ke/api/seramet/health/operational -ErrorAction SilentlyContinue
Write-Host "Production: ok=$($health.ok) build=$($health.buildId) schema=$($health.schemaVersion) issues=$($health.issues | ConvertTo-Json -Compress)"
