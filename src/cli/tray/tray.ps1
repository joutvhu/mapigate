# Mapigate tray icon for Windows using NotifyIcon
# IPC: stdin JSON commands, stdout JSON events
param([string]$IconPath, [string]$Tooltip)

$ErrorActionPreference = "Stop"

function Enable-HighDpiAwareness {
  try {
    # Use Reflection.Emit P/Invoke in memory instead of Add-Type C# source
    # to avoid spawning csc.exe / cvtres.exe on every Windows startup.
    $asm = [AppDomain]::CurrentDomain.DefineDynamicAssembly(
      (New-Object System.Reflection.AssemblyName "WinDpiDyn"),
      [System.Reflection.Emit.AssemblyBuilderAccess]::Run
    )
    $mod = $asm.DefineDynamicModule("WinDpiDyn")
    $tb = $mod.DefineType(
      "WinDpiNative",
      [System.Reflection.TypeAttributes]::Public -bor
      [System.Reflection.TypeAttributes]::Abstract -bor
      [System.Reflection.TypeAttributes]::Sealed
    )
    $mAttrs = [System.Reflection.MethodAttributes]::Public -bor
      [System.Reflection.MethodAttributes]::Static -bor
      [System.Reflection.MethodAttributes]::PinvokeImpl
    $cc = [Runtime.InteropServices.CallingConvention]::Winapi
    $cs = [Runtime.InteropServices.CharSet]::Auto

    $m1 = $tb.DefinePInvokeMethod("SetProcessDpiAwarenessContext", "user32.dll", $mAttrs, [System.Reflection.CallingConventions]::Standard, [bool], @([IntPtr]), $cc, $cs)
    $m1.SetImplementationFlags([System.Reflection.MethodImplAttributes]::PreserveSig)

    $m2 = $tb.DefinePInvokeMethod("SetThreadDpiAwarenessContext", "user32.dll", $mAttrs, [System.Reflection.CallingConventions]::Standard, [IntPtr], @([IntPtr]), $cc, $cs)
    $m2.SetImplementationFlags([System.Reflection.MethodImplAttributes]::PreserveSig)

    $m3 = $tb.DefinePInvokeMethod("SetProcessDpiAwareness", "shcore.dll", $mAttrs, [System.Reflection.CallingConventions]::Standard, [int], @([int]), $cc, $cs)
    $m3.SetImplementationFlags([System.Reflection.MethodImplAttributes]::PreserveSig)

    $m4 = $tb.DefinePInvokeMethod("SetProcessDPIAware", "user32.dll", $mAttrs, [System.Reflection.CallingConventions]::Standard, [bool], @(), $cc, $cs)
    $m4.SetImplementationFlags([System.Reflection.MethodImplAttributes]::PreserveSig)

    $native = $tb.CreateType()
    $contexts = @([IntPtr]::new(-4), [IntPtr]::new(-3))

    foreach ($context in $contexts) {
      try {
        if ($native::SetProcessDpiAwarenessContext($context)) { break }
      } catch {}
    }

    try { $native::SetProcessDpiAwareness(2) | Out-Null } catch {}
    try { $native::SetProcessDPIAware() | Out-Null } catch {}

    foreach ($context in $contexts) {
      try {
        $previous = $native::SetThreadDpiAwarenessContext($context)
        if ($previous -ne [IntPtr]::Zero) { break }
      } catch {}
    }
  } catch {
    # Fail-open: tray remains functional with default system DPI scaling
  }
}

Enable-HighDpiAwareness

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
[Console]::InputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

[System.Windows.Forms.Application]::EnableVisualStyles()
[System.Windows.Forms.Application]::SetCompatibleTextRenderingDefault($false)

$script:notifyIcon = New-Object System.Windows.Forms.NotifyIcon
$script:notifyIcon.Icon = New-Object System.Drawing.Icon($IconPath)
$script:notifyIcon.Text = $Tooltip
$script:notifyIcon.Visible = $true

$script:menu = New-Object System.Windows.Forms.ContextMenuStrip
$script:menu.Add_Opening({ Write-Event @{ type = "opening" } })
$script:notifyIcon.ContextMenuStrip = $script:menu
$script:items = @()

function Write-Event($obj) {
  $json = $obj | ConvertTo-Json -Compress
  [Console]::Out.WriteLine($json)
  [Console]::Out.Flush()
}

function Add-MenuItem($index, $title, $enabled) {
  $item = New-Object System.Windows.Forms.ToolStripMenuItem
  $item.Text = $title
  $item.Enabled = $enabled
  $idx = $index
  $item.Add_Click({ Write-Event @{ type = "click"; index = $idx } }.GetNewClosure())
  $script:menu.Items.Add($item) | Out-Null
  $script:items += $item
}

function Update-MenuItem($index, $title, $enabled) {
  if ($index -lt $script:items.Count) {
    $script:items[$index].Text = $title
    $script:items[$index].Enabled = $enabled
  }
}

function Set-Tooltip($text) {
  # NotifyIcon.Text max 63 chars
  if ($text.Length -gt 63) { $text = $text.Substring(0, 63) }
  $script:notifyIcon.Text = $text
}

# Non-blocking async stdin reader polled via timer on UI thread
# Note: [Console]::In is SyncTextReader on Windows PowerShell 5.1 (.NET Framework),
# whose ReadLineAsync() blocks synchronously on the UI thread. Wrap OpenStandardInput() directly.
$script:stdinReader = New-Object System.IO.StreamReader([Console]::OpenStandardInput(), [System.Text.Encoding]::UTF8)
$script:readTask = $script:stdinReader.ReadLineAsync()
$script:timer = New-Object System.Windows.Forms.Timer
$script:timer.Interval = 100
$script:timer.Add_Tick({
  try {
    while ($null -ne $script:readTask -and $script:readTask.IsCompleted) {
      if ($script:readTask.IsFaulted -or $script:readTask.IsCanceled) {
        $script:timer.Stop()
        $script:notifyIcon.Visible = $false
        $script:notifyIcon.Dispose()
        [System.Windows.Forms.Application]::Exit()
        return
      }
      $line = $script:readTask.Result
      if ($null -eq $line) {
        # Parent process closed stdin (EOF)
        $script:timer.Stop()
        $script:notifyIcon.Visible = $false
        $script:notifyIcon.Dispose()
        [System.Windows.Forms.Application]::Exit()
        return
      }
      $script:readTask = $script:stdinReader.ReadLineAsync()
      if ([string]::IsNullOrWhiteSpace($line)) { continue }
      $cmd = $line | ConvertFrom-Json
      switch ($cmd.action) {
        "add-item"    { Add-MenuItem $cmd.index $cmd.title $cmd.enabled }
        "update-item" { Update-MenuItem $cmd.index $cmd.title $cmd.enabled }
        "set-tooltip" { Set-Tooltip $cmd.text }
        "ready"       { Write-Event @{ type = "ready" } }
        "kill"        {
          $script:timer.Stop()
          $script:notifyIcon.Visible = $false
          $script:notifyIcon.Dispose()
          [System.Windows.Forms.Application]::Exit()
          return
        }
      }
    }
  } catch {
    Write-Event @{ type = "error"; message = $_.Exception.Message }
  }
})
$script:timer.Start()

Write-Event @{ type = "started" }
[System.Windows.Forms.Application]::Run()
