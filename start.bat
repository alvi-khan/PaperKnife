@echo off
setlocal
set "PAPER_KNIFE_LAUNCHER=%~f0"
powershell.exe -NoLogo -NoProfile -Command "$source = [IO.File]::ReadAllText($env:PAPER_KNIFE_LAUNCHER); $script = ($source -split '(?m)^# POWERSHELL\r?$', 2)[1]; & ([scriptblock]::Create($script))"
if errorlevel 1 pause
exit /b %errorlevel%

# POWERSHELL
$ErrorActionPreference = 'Stop'
$root = [IO.Path]::GetDirectoryName($env:PAPER_KNIFE_LAUNCHER)
$rootPrefix = $root.TrimEnd('\') + '\'
$listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0)
$types = @{
    '.html' = 'text/html; charset=utf-8'
    '.js' = 'text/javascript; charset=utf-8'
    '.css' = 'text/css; charset=utf-8'
    '.svg' = 'image/svg+xml'
}
$assets = @('index.html', 'favicon.svg', 'logo.svg', 'css/styles.css', 'tests/renderer.html', 'tests/renderer.test.js', 'tests/slow-render.html')
$assets += ('app attachment-safety download-urls header-safety fonts jost-data images limits parse-client parse-email parse-worker worker-source network-policy renderer scanners' -split ' ' | ForEach-Object { "js/$_.js" })
$assets += ('address-parser base64-decoder base64-encoder boundary-stack chunk-writer decode-strings errors html-entities mime-node otp-token pass-through-decoder postal-mime qp-decoder text-format' -split ' ' | ForEach-Object { "vendor/postal-mime/dist/esm/$_.js" })

function Send-Response($stream, $status, $type, [byte[]]$content, $headOnly) {
    $header = "HTTP/1.1 $status`r`nContent-Type: $type`r`nContent-Length: $($content.Length)`r`nConnection: close`r`nX-Content-Type-Options: nosniff`r`nCache-Control: no-store`r`n`r`n"
    $bytes = [Text.Encoding]::ASCII.GetBytes($header)
    $stream.Write($bytes, 0, $bytes.Length)
    if (-not $headOnly -and $content.Length) {
        $stream.Write($content, 0, $content.Length)
    }
    $stream.Flush()
}

# Fixed buffers, strict CRLF framing, and a deadline for the entire header.
function Read-BoundedRequest($stream, [int]$deadlineMs = 3000) {
    $clock = [Diagnostics.Stopwatch]::StartNew()
    $buffer = [byte[]]::new(1024)
    $line = [byte[]]::new(4096)
    $lines = [Collections.Generic.List[string]]::new()
    $length = 0; $total = 0; $cr = $false
    while ($true) {
        $remaining = $deadlineMs - $clock.ElapsedMilliseconds
        if ($remaining -le 0) { return @{Status='408 Request Timeout'} }
        if ($stream.CanTimeout) { $stream.ReadTimeout = [int]$remaining }
        try { $count = $stream.Read($buffer, 0, $buffer.Length) }
        catch { return @{Status='408 Request Timeout'} }
        if ($clock.ElapsedMilliseconds -ge $deadlineMs) { return @{Status='408 Request Timeout'} }
        if ($count -eq 0) { return @{Status='400 Bad Request'} }
        for ($i = 0; $i -lt $count; $i++) {
            $total++
            if ($total -gt 16384) { return @{Status='431 Request Header Fields Too Large'} }
            $byte = $buffer[$i]
            if ($cr) {
                if ($byte -ne 10) { return @{Status='400 Bad Request'} }
                $cr = $false
                if ($length -eq 0) {
                    if ($lines.Count -eq 0) { return @{Status='400 Bad Request'} }
                    return @{Status=''; Lines=$lines}
                }
                if ($lines.Count -ge 101) { return @{Status='431 Request Header Fields Too Large'} }
                $lines.Add([Text.Encoding]::ASCII.GetString($line,0,$length))
                $length = 0
            } elseif ($byte -eq 13) { $cr = $true }
            elseif (($byte -lt 32 -and $byte -ne 9) -or $byte -gt 126) { return @{Status='400 Bad Request'} }
            else {
                if ($length -ge $line.Length) { return @{Status='431 Request Header Fields Too Large'} }
                $line[$length] = $byte; $length++
            }
        }
    }
}

try {
    $listener.Start()
    $port = $listener.LocalEndpoint.Port
    $url = "http://127.0.0.1:$port/"
    Write-Host "Paper Knife: $url"
    Write-Host 'Close this window or press Ctrl+C to stop the local server.'
    if ($env:PAPER_KNIFE_NO_BROWSER -ne '1') { Start-Process $url }

    while ($true) {
        $client = $listener.AcceptTcpClient()
        try {
            $client.ReceiveTimeout = 2000
            $client.SendTimeout = 5000
            $stream = $client.GetStream()
            $parsed = Read-BoundedRequest $stream
            if ($parsed.Status) {
                Send-Response $stream $parsed.Status 'text/plain' ([Text.Encoding]::UTF8.GetBytes($parsed.Status)) $false
                continue
            }
            $request = $parsed.Lines[0]
            $hostHeader = ''
            $hostCount = 0
            for ($i = 1; $i -lt $parsed.Lines.Count; $i++) {
                $line = $parsed.Lines[$i]
                if ($line -notmatch '^[!#$%&''*+.^_`|~0-9A-Za-z-]+:') {
                    Send-Response $stream '400 Bad Request' 'text/plain' ([Text.Encoding]::UTF8.GetBytes('Invalid header')) $false
                    break
                }
                if ($line -match '^Host:\s*(.*)$') { $hostCount++; $hostHeader = $Matches[1].Trim() }
            }
            if ($i -lt $parsed.Lines.Count) { continue }
            if ($request -notmatch '^(GET|HEAD) (\S+) HTTP/1\.[01]$') {
                Send-Response $stream '405 Method Not Allowed' 'text/plain' ([Text.Encoding]::UTF8.GetBytes('Method not allowed')) $false
                continue
            }
            $headOnly = $Matches[1] -eq 'HEAD'
            $requestPath = ($Matches[2] -split '\?', 2)[0]
            if ($hostCount -ne 1 -or $hostHeader -ne "127.0.0.1:$port") {
                Send-Response $stream '400 Bad Request' 'text/plain' ([Text.Encoding]::UTF8.GetBytes('Invalid host')) $headOnly
                continue
            }
            try {
                if (-not $requestPath.StartsWith('/') -or $requestPath.StartsWith('//')) { throw 'Not found' }
                $relative = [Uri]::UnescapeDataString($requestPath.Substring(1))
                if ($relative -eq '') { $relative = 'index.html' }
                # Serve only app assets and the synthetic browser regression page.
                if ($assets -cnotcontains $relative) { throw 'Not found' }
                $candidate = $root
                foreach ($segment in ($relative -split '/')) {
                    $candidate = [IO.Path]::Combine($candidate, $segment)
                    if ((Get-Item -LiteralPath $candidate -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Not found' }
                }
                $file = [IO.Path]::GetFullPath([IO.Path]::Combine($root, $relative.Replace('/', '\')))
                $extension = [IO.Path]::GetExtension($file)
                if (-not $file.StartsWith($rootPrefix, [StringComparison]::OrdinalIgnoreCase) -or -not $types.ContainsKey($extension) -or -not [IO.File]::Exists($file)) { throw 'Not found' }
                # Check the normalized path as well, to prevent traversal to other directories.
                $normalized = $file.Substring($rootPrefix.Length).Replace('\', '/')
                if ($assets -cnotcontains $normalized) { throw 'Not found' }
                $content = [IO.File]::ReadAllBytes($file)
                Send-Response $stream '200 OK' $types[$extension] $content $headOnly
            } catch {
                Send-Response $stream '404 Not Found' 'text/plain' ([Text.Encoding]::UTF8.GetBytes('Not found')) $headOnly
            }
        } catch {
            # An abandoned connection should not stop the server.
        } finally {
            $client.Close()
        }
    }
} finally {
    $listener.Stop()
}
