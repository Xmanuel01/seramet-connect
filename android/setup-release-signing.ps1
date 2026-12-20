# Run on the Seramet owner's trusted Windows PC; never run in a shared shell.
# Requires JDK keytool, GitHub CLI and a configured android-release environment.
[CmdletBinding()]
param([string]$Repository = "Xmanuel01/seramet-connect",
      [string]$KeyDirectory = (Join-Path $HOME ".seramet-android-signing"))
$ErrorActionPreference = "Stop"
function Check-Exit([string]$Operation) {
  if ($LASTEXITCODE -ne 0) { throw "$Operation failed (exit $LASTEXITCODE)." }
}
function Set-ReleaseSecret([string]$Name, [string]$Value) {
  # Pass secrets through standard input, not command-line arguments or logs.
  $Value | gh secret set $Name --repo $Repository --env android-release
  Check-Exit "Setting $Name"
}
Get-Command keytool, gh -ErrorAction Stop | Out-Null
gh auth status
Check-Exit "GitHub authentication"
# Confirm the protected environment exists before generating key material.
gh api "repos/$Repository/environments/android-release" --silent
Check-Exit "Protected android-release environment lookup"
New-Item -ItemType Directory -Path $KeyDirectory -Force | Out-Null
$keystore = Join-Path $KeyDirectory "seramet-release.p12"
$certFile = Join-Path $KeyDirectory "seramet-release.cer"
$alias = "seramet-release"
if (Test-Path -LiteralPath $keystore) {
  throw "A keystore already exists at $keystore. Refusing to overwrite the permanent identity."
}
$secret = Read-Host "Create a strong release-keystore password (save it in your password manager)" -AsSecureString
$ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secret)
try {
  $password = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr)
  if ($password.Length -lt 20) { throw "Use at least 20 characters." }
  $env:SERAMET_TEMP_KEY_PASS = $password
  keytool -genkeypair -keystore $keystore -storetype PKCS12 -alias $alias -keyalg RSA -keysize 3072 -validity 10950 -dname "CN=Seramet POS,O=Seramet" -storepass:env SERAMET_TEMP_KEY_PASS -keypass:env SERAMET_TEMP_KEY_PASS
  Check-Exit "Generating release keystore"
  keytool -exportcert -keystore $keystore -storetype PKCS12 -alias $alias -storepass:env SERAMET_TEMP_KEY_PASS -file $certFile
  Check-Exit "Exporting public signing certificate"
  $fingerprint = (Get-FileHash -LiteralPath $certFile -Algorithm SHA256).Hash
  $base64 = [Convert]::ToBase64String([IO.File]::ReadAllBytes($keystore))
  Set-ReleaseSecret "SERAMET_ANDROID_KEYSTORE_B64" $base64
  Set-ReleaseSecret "SERAMET_ANDROID_STORE_PASSWORD" $password
  Set-ReleaseSecret "SERAMET_ANDROID_KEY_PASSWORD" $password
  Set-ReleaseSecret "SERAMET_ANDROID_KEY_ALIAS" $alias
  gh variable set SERAMET_ANDROID_CERT_SHA256 --repo $Repository --body $fingerprint
  Check-Exit "Pinning public certificate fingerprint"
  gh variable set SERAMET_ANDROID_SIGNING_READY --repo $Repository --body "true"
  Check-Exit "Enabling protected signing"
  Write-Host "Created permanent release identity at $keystore."
  Write-Host "Public SHA-256 certificate fingerprint: $fingerprint"
  Write-Host "Back up the encrypted keystore offline and keep the password in your password manager."
} finally {
  Remove-Item Env:SERAMET_TEMP_KEY_PASS -ErrorAction SilentlyContinue
  [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr)
  $password = $null
  $base64 = $null
  $secret.Dispose()
}
