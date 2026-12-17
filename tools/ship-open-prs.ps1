# Ship the ready Seramet PRs into main, one at a time, in a fixed order.
# Run from C:\Users\USER\Desktop\seramet-connect:   powershell -ExecutionPolicy Bypass -File .seramet\ship-open-prs.ps1
# Review-only unless -Ship is explicitly supplied. Manual gates require -CertifiedPRs and current head.
# Every actual merge can deploy production. Run only outside active trading.
# Skipped automatically: conflicts, failing CI, PRs that add database migrations (need a production DB step first).
param([switch]$Ship, [int[]]$CertifiedPRs = @())
$ErrorActionPreference = "Continue"
$repo = "Xmanuel01/seramet-connect"

# Ship order (17 Dec 2026). Checked: these merge into main one after another with no conflicts.
#  347 vite and semver security update first: the dependency audit fails every PR without it
#  314 release asset continuity, so later deploys keep old assets for open tills
#  340 printers page save warning, 345 menu item blank price, 324 QR reliability (small, independent)
#  307 dead controls and business-day cutoff (large UI change)
#  327 delivery reliability, 326 refund approval by a different employee
#  336 kitchen/bar/prep consolidation (largest, last)
# Not shipped on purpose:
#  325, 329, 333, 334 - consolidated into #336 (would duplicate it)
#  315 - its migrations reuse 0042/0043 (already used in production); must be renumbered first
#  336 stays behind its certification gate: offline KDS replay and server acknowledgement must both pass.
$order = @(347, 314, 340, 345, 324, 307, 327, 326, 336)
$excluded = @(315, 325, 329, 333, 334, 346)
# Operator must certify documented non-CI release gates on the current head.
$manualGates = @(314, 324, 307, 327, 326, 336)
# All feature releases depend on the certified security baseline.
$dependencies = @{
  314 = @(347); 340 = @(347); 345 = @(347); 324 = @(347); 307 = @(347)
  327 = @(347, 307); 326 = @(347, 307, 327); 336 = @(347, 307, 327, 326)
}
$expected = @{
  347 = @("Seramet CI", "Seramet Certification Contract (cheap PR guard)", "Verify Financials PostgreSQL", "Verify POS PostgreSQL", "Verify menu import PostgreSQL", "Verify Pilot Browser Workflows")
  314 = @("Seramet CI", "Seramet Certification Contract (cheap PR guard)", "Verify Pilot Browser Workflows")
  340 = @("Seramet CI", "Seramet Certification Contract (cheap PR guard)", "Verify POS PostgreSQL", "Verify Pilot Browser Workflows")
  345 = @("Seramet CI", "Seramet Certification Contract (cheap PR guard)", "Verify menu import PostgreSQL", "Verify Pilot Browser Workflows")
  324 = @("Seramet CI", "Seramet Certification Contract (cheap PR guard)", "Verify Pilot Browser Workflows")
  307 = @("Seramet CI", "Seramet Certification Contract (cheap PR guard)", "Verify Financials PostgreSQL", "Verify Operational POS Demo", "Verify POS PostgreSQL", "Verify Pilot Browser Workflows")
  327 = @("Seramet CI", "Seramet Certification Contract (cheap PR guard)", "Verify POS PostgreSQL", "Verify Pilot Browser Workflows")
  326 = @("Seramet CI", "Seramet Certification Contract (cheap PR guard)", "Verify Financials PostgreSQL", "Verify POS PostgreSQL", "Verify Pilot Browser Workflows")
  336 = @("Seramet CI", "Seramet Certification Contract (cheap PR guard)", "Verify Financials PostgreSQL", "Verify POS PostgreSQL", "Verify Pilot Browser Workflows")
}
Write-Host "Queue: $($order -join ', ')"
Write-Host "Excluded: $($excluded -join ', ')"
if (-not $Ship) {
  Write-Host "Review only: no branch updates, approvals, merges or deployments." -ForegroundColor Cyan
  foreach ($n in $order) {
    gh pr view $n --repo $repo --json number,state,isDraft,mergeable,headRefOid
  }
  return
}
if (-not (Test-Path "scripts/solo-release-approval.mjs")) { throw "Run from the Seramet repository root." }
if (-not (Test-Path ".seramet")) { New-Item -ItemType Directory ".seramet" | Out-Null }

function Test-CurrentHead([string]$head) {
  $main = gh api "repos/$repo/git/ref/heads/main" --jq .object.sha
  if ($LASTEXITCODE -ne 0 -or -not $main) { return $false }
  $behind = gh api "repos/$repo/compare/$main...$head" --jq .behind_by
  return ($LASTEXITCODE -eq 0 -and "$behind" -eq "0")
}
function Test-RequiredWorkflows([int]$n,[string]$sha) {
  $json = gh api "repos/$repo/actions/runs?head_sha=$sha&event=pull_request&per_page=100"
  if ($LASTEXITCODE -ne 0 -or -not $json) { return $false }
  try { $runs = ($json | Out-String | ConvertFrom-Json).workflow_runs } catch { return $false }
  foreach ($name in $expected[$n]) {
    $run = $runs | Where-Object { $_.name -eq $name -and $_.head_sha -eq $sha } | Sort-Object run_number,run_attempt -Descending | Select-Object -First 1
    if (-not $run -or $run.status -ne "completed" -or $run.conclusion -ne "success") { return $false }
  }
  return $true
}

$shipped = @(); $skipped = @()
foreach ($n in $order) {
  Write-Host "`n===== PR #$n =====" -ForegroundColor Cyan
  $prState = gh pr view $n --repo $repo --json state --jq .state
  if ($LASTEXITCODE -ne 0 -or $prState -ne "OPEN") { $skipped += "#$($n): not open or lookup failed"; continue }
  if ($n -in $manualGates -and $n -notin $CertifiedPRs) { $skipped += "#$($n): operator certification outstanding"; continue }
  $blocked = @()
  foreach ($dep in $dependencies[$n]) {
    $depState = gh pr view $dep --repo $repo --json state --jq .state
    if ($LASTEXITCODE -ne 0 -or $depState -ne "MERGED") { $blocked += $dep }
  }
  if ($blocked.Count) { $skipped += "#$($n): overlapping predecessor(s) not merged: $($blocked -join ', ')"; continue }
  $files = @(gh api --paginate "repos/$repo/pulls/$n/files" --jq '.[].filename')
  if ($LASTEXITCODE -ne 0 -or -not $files.Count) { $skipped += "#$($n): changed files unavailable"; continue }
  if ($files | Where-Object { $_ -match '(^|/)(migrations|migration)/' -or $_ -match '\.sql$' }) { $skipped += "#$($n): database change requires separate release"; continue }
  $oldHead = gh pr view $n --repo $repo --json headRefOid --jq .headRefOid
  if ($LASTEXITCODE -ne 0 -or -not $oldHead) { $skipped += "#$($n): head unavailable"; continue }
  if (-not (Test-CurrentHead $oldHead)) {
    gh pr update-branch $n --repo $repo
    if ($LASTEXITCODE -ne 0) { $skipped += "#$($n): branch update failed or conflict"; continue }
  }
  $state = gh pr view $n --repo $repo --json mergeable --jq .mergeable
  for ($i=0; $state -eq "UNKNOWN" -and $i -lt 10; $i++) { Start-Sleep 6; $state = gh pr view $n --repo $repo --json mergeable --jq .mergeable }
  if ($LASTEXITCODE -ne 0 -or $state -ne "MERGEABLE") { $skipped += "#$($n): conflict or unknown mergeability"; continue }
  $sha = gh pr view $n --repo $repo --json headRefOid --jq .headRefOid
  if ($LASTEXITCODE -ne 0 -or -not $sha -or -not (Test-CurrentHead $sha)) { $skipped += "#$($n): branch freshness unverified"; continue }
  if ($n -in $manualGates -and $sha -ne $oldHead) { $skipped += "#$($n): updated head requires manual recertification"; continue }
  $draft = gh pr view $n --repo $repo --json isDraft --jq .isDraft
  if ($LASTEXITCODE -ne 0) { $skipped += "#$($n): draft lookup failed"; continue }
  if ($draft -eq "true") {
    gh pr ready $n --repo $repo
    if ($LASTEXITCODE -ne 0) { $skipped += "#$($n): ready failed"; continue }
  }
  Start-Sleep 45
  gh pr checks $n --repo $repo --watch --interval 30
  if ($LASTEXITCODE -ne 0) { $skipped += "#$($n): CI failed, pending or unavailable"; continue }
  $checkJson = gh pr checks $n --repo $repo --json name,state
  if ($LASTEXITCODE -ne 0 -or -not $checkJson) { $skipped += "#$($n): no CI evidence"; continue }
  try { $checks = @($checkJson | Out-String | ConvertFrom-Json) } catch { $skipped += "#$($n): invalid CI evidence"; continue }
  if (-not ($checks | Where-Object { $_.state -eq "SUCCESS" }) -or ($checks | Where-Object { $_.state -notin @("SUCCESS","SKIPPED","NEUTRAL") })) { $skipped += "#$($n): CI not green"; continue }
  if (-not (Test-RequiredWorkflows $n $sha)) { $skipped += "#$($n): required workflow missing, pending or failed on exact head"; continue }
  $freshHead = gh pr view $n --repo $repo --json headRefOid --jq .headRefOid
  if ($LASTEXITCODE -ne 0 -or $freshHead -ne $sha -or -not (Test-CurrentHead $sha)) { $skipped += "#$($n): head or main changed after CI"; continue }
  $nonce = [guid]::NewGuid().ToString()
  $expires = (Get-Date).ToUniversalTime().AddMinutes(90).ToString("yyyy-MM-ddTHH:mm:ssZ")
  $file = ".seramet\approval-$n.txt"
  $body = "SERAMET_SOLO_RELEASE_APPROVAL_V1`n{`"commit`":`"$sha`",`"pull_request`":$n,`"scope`":`"production-promotion`",`"nonce`":`"$nonce`",`"expires_at`":`"$expires`"}`n"
  [IO.File]::WriteAllText((Join-Path (Get-Location) $file), $body)
  $cid = gh api "repos/$repo/issues/$n/comments" -F "body=@$file" --jq .id
  if ($LASTEXITCODE -ne 0 -or -not $cid) { $skipped += "#$($n): approval comment failed"; continue }
  node scripts/solo-release-approval.mjs --pr $n --comment-id $cid --sha $sha --scope production-promotion --publish-production-status
  if ($LASTEXITCODE -ne 0) { $skipped += "#${n}: approval check failed"; continue }
  Start-Sleep 10
  $freshHead = gh pr view $n --repo $repo --json headRefOid --jq .headRefOid
  if ($LASTEXITCODE -ne 0 -or $freshHead -ne $sha -or -not (Test-CurrentHead $sha)) { $skipped += "#$($n): release baseline changed after approval"; continue }
  gh pr merge $n --repo $repo --merge --match-head-commit $sha
  if ($LASTEXITCODE -eq 0) { $shipped += "#$n"; Write-Host "MERGED #$n" -ForegroundColor Green }
  else { $skipped += "#${n}: merge refused (open review threads or main moved)" }
}
Write-Host "`n===== RESULT =====" -ForegroundColor Cyan
Write-Host "Shipped: $($shipped -join ', ')"
Write-Host "Skipped:"; $skipped | ForEach-Object { Write-Host "  $_" }
$health = Invoke-RestMethod https://pos.seramet.co.ke/api/seramet/health/operational -ErrorAction SilentlyContinue
Write-Host "Production: ok=$($health.ok) build=$($health.buildId) schema=$($health.schemaVersion) issues=$($health.issues | ConvertTo-Json -Compress)"
