import { win32 } from 'path';

/**
 * Windows' own programs by their full path. Started by a bare name, a program is
 * looked for in the folder the server was started in first, so one of the same
 * name there would run instead.
 */
function inWindows(...parts: string[]): string {
  return win32.join(process.env.SystemRoot || process.env.windir || 'C:\\Windows', ...parts);
}

export function windowsPowerShell(): string {
  return inWindows('System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

/**
 * What Windows PowerShell is started with, plus `extra`. PowerShell 7 puts its own
 * module folders in PSModulePath, and Windows PowerShell started below it finds
 * those first and can not load them, so not even Add-Type works. Without the
 * variable it uses its own.
 */
export function windowsPowerShellEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const env = Object.entries(process.env).filter(([name]) => !/^PSModulePath$/i.test(name));
  return { ...Object.fromEntries(env), ...extra };
}

export function windowsExplorer(): string {
  return inWindows('explorer.exe');
}
