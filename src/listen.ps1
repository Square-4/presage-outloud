# Starts the Speak-mode word check (src/listen.cs) with what every Windows 10/11 has built in.
# main.js runs this only after "Speak" was chosen. -Wav is for development: a file instead of the microphone.
param([string]$Wav = '')
$ErrorActionPreference = 'Stop'
try {
  Add-Type -AssemblyName System.Speech, System.Web.Extensions
  Add-Type -Path (Join-Path $PSScriptRoot 'listen.cs') -ReferencedAssemblies System.Speech, System.Web.Extensions
} catch {
  [Console]::Out.WriteLine('{"k":"error","name":"NoRecognizer","message":"Windows speech could not be loaded"}')
  exit 1
}
exit [OutLoudListener]::Run($Wav)
