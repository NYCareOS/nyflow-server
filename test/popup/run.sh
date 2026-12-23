#!/bin/sh
# ตรวจ Popup.cs ด้วย Mono (C# 5) และไวยากรณ์ PowerShell ใน Docker: sh test/popup/run.sh
set -eu
cd "$(dirname "$0")/../.."; W=$PWD; C=nypop-$$; trap 'docker rm -f $C >/dev/null 2>&1' EXIT
docker run -d --name $C --entrypoint node -v "$W/nyflow-insight/app:/app:ro" -v "$W/test/popup:/t:ro" nyflow-insight:1.1-scan /t/feeds.mjs >/dev/null
until docker logs $C 2>&1 | grep -q ready; do [ "$(docker inspect -f '{{.State.Running}}' $C)" = true ] || { docker logs $C; exit 1; }; sleep .3; done
docker run --rm --network container:$C -v "$W/nyflow-insight/popup-windows:/p:ro" -v "$W/test/popup:/t:ro" mono:6.12 sh -ec '
R="-r:System.Windows.Forms.dll -r:System.Drawing.dll -r:System.Web.Extensions.dll"
mcs -langversion:5 -warnaserror -target:winexe $R -out:/tmp/NYFlowPopup.exe /p/Popup.cs && echo "compile OK"
mcs -langversion:5 $R -main:Harness -out:/tmp/h.exe /p/Popup.cs /t/Harness.cs && mono /tmp/h.exe'
docker run --rm -v "$W/nyflow-insight/popup-windows:/p:ro" mcr.microsoft.com/dotnet/sdk:8.0 pwsh -NoProfile -Command '
$bad=0; Get-ChildItem /p/*.ps1 | ForEach-Object { $e=$null; [void][Management.Automation.Language.Parser]::ParseFile($_.FullName,[ref]$null,[ref]$e); $bad+=$e.Count; "$($_.Name): $($e.Count) syntax errors"; $e }; exit $bad'
