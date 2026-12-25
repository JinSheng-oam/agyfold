import { execFile } from 'node:child_process';

const NOTIFY_COOLDOWN_MS = 15_000;
const lastNotifyMap = new Map();

function sanitizeToastText(text, maxLen = 140) {
  return String(text || '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/['"`$<>&|;]/g, ' ')
    .trim()
    .slice(0, maxLen);
}

/**
 * Fires a lightweight non-blocking Windows toast notification (best-effort).
 * Never throws or blocks the Sidecar event loop.
 */
export function sendDesktopNotification({ key = 'default', title, message, enabled = true }) {
  if (!enabled) return false;
  if (process.platform !== 'win32') return false;

  const now = Date.now();
  const prev = lastNotifyMap.get(key) || 0;
  if (now - prev < NOTIFY_COOLDOWN_MS) return false;
  lastNotifyMap.set(key, now);

  const safeTitle = sanitizeToastText(title || 'AgyFold', 64);
  const safeMsg = sanitizeToastText(message || '', 160);
  if (!safeMsg) return false;

  const psScript = [
    '$ErrorActionPreference = "SilentlyContinue"',
    '[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] > $null',
    '[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] > $null',
    `$t = [System.Security.SecurityElement]::Escape('${safeTitle}')`,
    `$b = [System.Security.SecurityElement]::Escape('${safeMsg}')`,
    '$xml = New-Object Windows.Data.Xml.Dom.XmlDocument',
    '$xml.LoadXml("<toast><visual><binding template=`"ToastGeneric`"><text>$t</text><text>$b</text></binding></visual></toast>")',
    '$toast = New-Object Windows.UI.Notifications.ToastNotification $xml',
    '$notifier = [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier("AgyFold")',
    '$notifier.Show($toast)',
  ].join('; ');

  try {
    const child = execFile(
      'pwsh',
      ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', psScript],
      { timeout: 4000, windowsHide: true },
      () => {
        // best-effort; ignore failures
      }
    );
    child.unref?.();
    return true;
  } catch {
    return false;
  }
}
