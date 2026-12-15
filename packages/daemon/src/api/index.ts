/**
 * The localhost API consumed by the CLI, the dashboard and the MCP server.
 *
 * Binds `127.0.0.1` only and requires a bearer token generated at first start
 * and stored 0600 in the data dir. Both are asserted by tests; a regression
 * here is a vulnerability rather than a bug.
 *
 * Routes:
 *   GET  /api/health                      → daemon liveness and protocol version
 *   GET  /api/repos                       → watched repos
 *   GET  /api/repos/:id/branches          → in-flight branches and dirty state
 *   GET  /api/repos/:id/sessions          → live agent sessions
 *   GET  /api/repos/:id/collection        → where its shadow collection is
 *   GET  /api/repos/:id/analysis          → pairs that could not be judged
 *   GET  /api/repos/:id/findings          → live findings: open ranked, then stale
 *   GET  /api/findings/:id                → finding with full evidence
 *   GET  /api/budget                      → false-positive budget
 *   POST /api/sessions                    → an agent hook reporting a session
 *   POST /api/repos/:id/check             → force-check a pair
 *   POST /api/findings/:id/dismiss        → dismiss a finding
 *   GET  /api/repos/:id/order             → recommended merge order
 *   WS   /ws                              → live event stream for the dashboard
 *
 * All but the last two are served. Those describe the shape being built toward
 * and are not routes yet: nothing produces a merge order or a stream, and a
 * route answering an empty one would say "nothing to order" rather than "not
 * built".
 */
export { createApiServer } from './server.js';
export type { ApiOptions, ApiServer, Bound } from './server.js';
export { bearerToken, ensureToken, tokenMatches } from './token.js';
