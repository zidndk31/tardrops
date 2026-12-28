import { buildBadgeSpec, buildTooltipText } from '../shared/parsers.js';

/**
 * Updates ONLY the Chrome toolbar icon badge and hover tooltip (no desktop toast notifications).
 */
export async function syncActionBadge(status, runtime, prefs) {
  try {
    const spec = buildBadgeSpec(status);
    await chrome.action.setBadgeText({ text: spec.text });
    await chrome.action.setBadgeBackgroundColor({ color: spec.color });
    if (typeof chrome.action.setBadgeTextColor === 'function') {
      await chrome.action.setBadgeTextColor({ color: spec.textColor });
    }
    const title = buildTooltipText(status, runtime, prefs);
    await chrome.action.setTitle({ title });
  } catch (_) {}
}
