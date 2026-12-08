// Compatibility shim for src/app.js. The former public dashboard is disabled.
// Keep the bot's existing health and readiness endpoints intact.
export function mountVouchDashboard(app) {
  app.use(['/vouch-dashboard', '/api/vouch-dashboard', '/vouch', '/api/vouch'], (_req, res) => res.sendStatus(404));
}
