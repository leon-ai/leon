param(
  [Parameter(Mandatory = $true)][string]$Path,
  [Parameter(Mandatory = $true)][string]$ProductName,
  [Parameter(Mandatory = $true)][string]$Version
)
$ErrorActionPreference = 'Stop'
$Signature = Get-AuthenticodeSignature -LiteralPath $Path
if ($Signature.Status -ne 'Valid' -or $null -eq $Signature.TimeStamperCertificate) {
  throw "Missing or invalid timestamped Authenticode signature on $Path."
}
if (-not $env:SIGNPATH_PUBLISHER -or $Signature.SignerCertificate.Subject -ne $env:SIGNPATH_PUBLISHER) {
  throw "Unexpected signing certificate subject on $Path."
}
if ($env:SIGNPATH_TEST_CERTIFICATE -and
    [Convert]::ToBase64String($Signature.SignerCertificate.RawData) -cne $env:SIGNPATH_TEST_CERTIFICATE) {
  throw "Unexpected test signing certificate on $Path."
}
$Info = (Get-Item -LiteralPath $Path).VersionInfo
if ($Info.ProductName -ne $ProductName -or $Info.FileVersion -ne $Version) {
  throw "Unexpected product or release version on $Path."
}
