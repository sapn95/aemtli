// The number of held calls beside Approvals in the menu, and on the app's
// icon where the system shows one, so a call that waits is seen from every
// page, not only from the overview. Asked when the page loads and when it
// comes back to the front; a failure leaves the number as it was.

export function showPending() {
  const badge = document.getElementById('pending-count');
  if (!badge) return;
  const look = async () => {
    if (document.visibilityState !== 'visible') return;
    try {
      const res = await fetch('/api/approvals/count', { cache: 'no-store' });
      if (!res.ok || res.redirected) return;
      const { pending = 0 } = await res.json();
      badge.textContent = String(pending);
      badge.hidden = !pending;
      badge.setAttribute('aria-label', `${pending} waiting`);
      if (pending) navigator.setAppBadge?.(pending)?.catch(() => {});
      else navigator.clearAppBadge?.()?.catch(() => {});
    } catch {
      // Offline for the moment: the number stays as it was.
    }
  };
  look();
  document.addEventListener('visibilitychange', look);
}
