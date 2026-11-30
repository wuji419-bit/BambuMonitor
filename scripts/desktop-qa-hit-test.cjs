const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

// Query the hidden test HWND without moving the pointer or activating the window.
async function hitTest(window, points) {
  if (process.platform !== 'win32') return [];
  const scale = await window.webContents.executeJavaScript('devicePixelRatio');
  const handle = window.getNativeWindowHandle().readBigUInt64LE().toString();
  const nativePoints = points.map((point) => ({
    name: point.name, x: Math.round(point.x * scale), y: Math.round(point.y * scale),
  }));
  const script = `
    [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false);
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class BackgroundHitTest {
[StructLayout(LayoutKind.Sequential)] public struct Point { public int X; public int Y; }
[DllImport("user32.dll")] public static extern bool ClientToScreen(IntPtr hwnd, ref Point point);
[DllImport("user32.dll")] public static extern IntPtr SendMessageTimeout(IntPtr hwnd, uint message, IntPtr wparam, IntPtr lparam, uint flags, uint timeout, out UIntPtr result);
}
'@
    $qaHandle = [IntPtr]::new([long]${handle});
    $qaOrigin = [BackgroundHitTest+Point]::new();
    [void][BackgroundHitTest]::ClientToScreen($qaHandle, [ref]$qaOrigin);
    $qaPoints = '${JSON.stringify(nativePoints)}' | ConvertFrom-Json;
    $qaResults = foreach ($qaPoint in $qaPoints) {
      $qaX = $qaOrigin.X + $qaPoint.x; $qaY = $qaOrigin.Y + $qaPoint.y;
      $qaPacked = [long](($qaY -band 65535) * 65536 + ($qaX -band 65535));
      $qaResult = [UIntPtr]::Zero;
      $qaSent = [BackgroundHitTest]::SendMessageTimeout($qaHandle, 0x84, [IntPtr]::Zero, [IntPtr]::new($qaPacked), 2, 2000, [ref]$qaResult);
      if ($qaSent -eq [IntPtr]::Zero) { throw 'Hidden-window hit test timed out' }
      [pscustomobject]@{name=$qaPoint.name; hit=[int]$qaResult.ToUInt64()};
    }; ConvertTo-Json -Compress -InputObject @($qaResults);
  `;
  const { stdout } = await promisify(execFile)('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64'),
  ], { windowsHide: true, timeout: 15000 });
  return JSON.parse(stdout.trim());
}

module.exports = { hitTest };
