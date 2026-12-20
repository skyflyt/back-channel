// Back Channel worker: the scheduled task's hidden launcher (same-account access S8).
//
// The task runs: wscript.exe //B //NoLogo //E:JScript run-hidden.js <node.exe> <cli.mjs> <state directory> [--lists] [--vault]
// wscript is a windowed program, so no console window opens (powershell.exe as the task's action flashed one). It
// starts the worker with no window, waits for it, and exits with its exit code. The worker watches this process
// (--parent-pid parent): ending the task ends this launcher, and the worker stops by itself within 5 seconds.
//
// JScript, not VBScript: Windows is retiring VBScript; the JScript engine of Windows Script Host stays. The three
// arguments are paths written by install-dispatch-worker.ps1. Windows paths cannot contain a double quote, so quoting
// each one is exact; anything else is refused. After them come the worker's modes the installer was given (-Lists,
// -Vault): only --lists and --vault, each at most once; any other word is refused.
var args = WScript.Arguments;
if (args.length < 3 || args.length > 5) WScript.Quit(2);
var parts = [];
for (var i = 0; i < 3; i++) {
  var a = args.Item(i);
  if (!a || a.indexOf('"') >= 0) WScript.Quit(2);
  parts.push('"' + a + '"');
}
var modes = '';
var seen = {};
for (var j = 3; j < args.length; j++) {
  var m = args.Item(j);
  if ((m !== '--lists' && m !== '--vault') || seen[m]) WScript.Quit(2);
  seen[m] = true;
  modes += ' ' + m;
}
var line = parts[0] + ' ' + parts[1] + ' --state ' + parts[2] + ' run --parent-pid parent' + modes;
WScript.Quit(new ActiveXObject("WScript.Shell").Run(line, 0, true));
