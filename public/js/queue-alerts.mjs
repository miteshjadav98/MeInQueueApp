// Each ticket page starts silent, even if this origin already has permission.
export function queueAlerts(alerts, hasPermission) {
  let enabled = false;
  let previous = null;
  return {
    async enable() {
      try {
        enabled = await alerts.enable() && hasPermission();
      } catch {
        enabled = false;
      }
      return enabled;
    },
    update(ticket) {
      if (!enabled || !hasPermission()) return;
      const next = ticket.status === 'waiting' && ticket.peopleAhead === 0;
      const state = next ? 'next' : ticket.status;
      if (previous === state) return;
      previous = state;
      if (next) {
        alerts.fire(`Token ${ticket.token} — you are next`, `${ticket.org.name}: please get ready.`);
      } else if (state === 'called') {
        alerts.fire(`Token ${ticket.token} — called`, `Please go to ${ticket.counter || 'the counter'}.`);
      }
    },
  };
}
