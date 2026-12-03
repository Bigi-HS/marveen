import http from 'node:http'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { execSync, execFileSync } from 'node:child_process'
import { PROJECT_ROOT, WEB_HOST, DASHBOARD_PUBLIC_URL } from './config.js'
import { bindServer } from './web-bind.js'
import { SERVER_BOOT_AT_PATH } from './server-boot-path.js'
import { loadOrCreateDashboardToken, initDashboardToken, getDashboardToken, checkBearerToken, extractBearer, buildDashboardAccessMessage, createSession, verifySession, revokeSession, parseCookies, classifyRequestOrigin, rateLimitKey, verifyPassword, hasPasswordCredentials, SESSION_COOKIE_NAME, SESSION_MAX_AGE_SECONDS } from './web/dashboard-auth.js'
import { getDb } from './db.js'
import { resolveRequestIdentity, logFromBindingStatus } from './web/agent-identity-binding.js'
import { type AgentIdentity } from './web/agent-token-registry.js'
import { json, readBody } from './web/http-helpers.js'
import { createRateLimiter } from './web/rate-limit.js'
import { securityHeaders } from './web/security-headers.js'
import { AGENTS_BASE_DIR, listAgentNames } from './web/agent-config.js'
import { ensureAgentHooks, ensureDefaultScheduledTasks } from './web/agent-scaffold.js'
import { refreshMarveenBotUsername } from './web/telegram.js'
import { startMessageRouter } from './web/message-router.js'
import { startAckClearObserver } from './web/delivery-ack-observer.js'
import { compactDeliverySentinelsOnBoot, startDeliverySentinelMaintenance } from './web/delivery-sentinel-maintenance.js'
import { startUpdateChecker } from './web/update-checker.js'
import { startMcpListChecker } from './web/mcp-list.js'
import { maybeStartScheduleRunner } from './web/schedule-runner.js'
import { startUsageRefresher } from './web/usage-refresher.js'
import { applyKanbanMigrations } from './noa-kanban.js'
import { applyMemoryMigrations } from './noa-memory.js'
import { startChannelPluginMonitor } from './web/channel-monitor.js'
import { startInboundProber } from './web/inbound-probe.js'
import { startChannelHealthMonitor } from './web/channel-health-monitor.js'
import { recoverOrchestratorPipeOnce } from './web/telegram-pipe-watchdog.js'
import { startStuckInputWatcher } from './web/stuck-input-watcher.js'
import { startStuckToolCallWatcher } from './web/stuck-tool-call-watcher.js'
import { startWedgedQueueWatcher } from './web/wedged-queue-watcher.js'
import { startReauthHealer } from './web/reauth-healer.js'
import { startAutoRestartRunner } from './web/auto-restart-runner.js'
import { startSessionSizeWatcher } from './web/session-size-watcher.js'
import { startTmuxTitleWatcher } from './web/tmux-title.js'
import { startAgentStatusWatcher } from './web/agent-status-watcher.js'
import { startSupervisorSentinel } from './web/supervisor-sentinel.js'
import { logger } from './logger.js'
import { tryHandleProfiles } from './web/routes/profiles.js'
import { tryHandleMessages } from './web/routes/messages.js'
import { tryHandleAgentTerminal } from './web/routes/agent-terminal.js'
import { tryHandleEvents } from './web/routes/events.js'
import { isSseStreamPath } from './web/sse-paths.js'
import { tryHandleAgentActions } from './web/routes/agent-actions.js'
import { tryHandleAgentTaskState } from './web/routes/agent-taskstate.js'
import { tryHandleAgentCheckpoint } from './web/routes/agent-checkpoint.js'
import { applyCheckpointMigrations } from './web/agent-checkpoint.js'
import { tryHandleAgentContinuityBudget } from './web/routes/agent-continuity-budget.js'
import { startWalMaintenance } from './noa-db.js'
import { startTelemetryRollupTimer } from './web/telemetry.js'
import { tryHandleShutdownMarker } from './web/routes/shutdown-marker.js'
import { sweepOrphanTaskStates } from './web/agent-taskstate.js'
import { tryHandleDailyLog } from './web/routes/daily-log.js'
import { tryHandleMemories } from './web/routes/memories.js'
import { tryHandleMigrate } from './web/routes/migrate.js'
import { tryHandleKanban } from './web/routes/kanban.js'
import { tryHandleKanbanCfd } from './web/routes/kanban-cfd.js'
import { tryHandleKanbanSla } from './web/routes/kanban-sla.js'
import { tryHandleKanbanQuery } from './web/routes/kanban-query.js'
import { tryHandlePipelineRealityGate } from './web/routes/pipeline-reality-gate.js'
import { tryHandleTodos } from './web/routes/todos.js'
import { tryHandleSchedules } from './web/routes/schedules.js'
import { tryHandleLifeRpg } from './web/routes/life-rpg.js'
import { tryHandleConnectors } from './web/routes/connectors.js'
import { tryHandleAgentsSkills } from './web/routes/agents-skills.js'
import { tryHandleSkills } from './web/routes/skills.js'
import { tryHandleAgents } from './web/routes/agents.js'
import { tryHandleMarveen } from './web/routes/marveen.js'
import { tryHandleRecall } from './web/routes/recall.js'
import { tryHandleBackgroundTasks, sweepOrphanedBackgroundTasks } from './web/routes/background-tasks.js'
import { tryHandleOverview } from './web/routes/overview.js'
import { tryHandleUpdates } from './web/routes/updates.js'
import { tryHandleStatus } from './web/routes/status.js'
import { tryHandleAutonomy } from './web/routes/autonomy.js'
import { tryHandleTokenUsage } from './web/routes/token-usage.js'
import { tryHandleUsage } from './web/routes/usage.js'
import { tryHandleIdeas } from './web/routes/ideas.js'
import { tryHandleToolLog } from './web/routes/tool-log.js'
import { tryHandleTelemetry } from './web/routes/telemetry.js'
import { tryHandleCodetree } from './web/routes/codetree.js'
import { tryHandleRgb } from './web/routes/rgb.js'
import { tryHandleRun } from './web/routes/run.js'
import { tryHandleGate } from './web/routes/gate.js'
import { tryHandleGateBoard } from './web/routes/gate-board.js'
import { tryHandleGithub } from './web/routes/github.js'
import { tryHandleReleaseFreeze } from './web/routes/release-freeze.js'
import { tryHandleAck } from './web/routes/ack.js'
import { tryHandleAgentCategories } from './web/routes/agent-categories.js'
import { tryHandleAdmin } from './web/routes/admin.js'
import { tryHandlePublicDigest } from './web/routes/public-digest.js'
import { tryHandleAnalytics } from './web/routes/analytics.js'
import { applyAnalyticsMigrations } from './analytics/storage.js'
import { tryHandleRules, applyRuleMigrations } from './web/routes/rules.js'
import { tryHandleResearchSearch, applyResearchFtsMigrations } from './web/routes/research-search.js'
import { tryHandleNotify } from './web/routes/notify.js'
import { tryHandleGmailLabelHealth } from './web/routes/gmail-label-health.js'
import { tryHandleGithubSearch } from './web/routes/github-search.js'
import { tryHandleBondSrs } from './web/routes/bond-srs.js'
import { tryHandleHibikiNutrition } from './web/routes/hibiki-nutrition.js'
import { tryHandleGuardEvents } from './web/routes/guard-events.js'
import { tryHandleFleet } from './web/routes/fleet.js'
import { tryHandleCurator } from './web/routes/curator.js'
import { tryHandleMetrics } from './web/routes/metrics.js'
import { tryHandleHealthIngest } from './web/routes/health-ingest.js'
import { tryHandleHealthIngestRaw } from './web/routes/health-ingest-raw.js'
import { tryHandleZeppFreshness } from './web/routes/health-zepp-freshness.js'
import { tryHandleZeppAnomalies } from './web/routes/health-zepp-anomalies.js'
import { tryHandleMedia } from './web/routes/media.js'
import { applyMediaMigrations } from './noa-media.js'
import { tryHandlePush, applyPushMigrations } from './web/routes/push.js'
import { tryHandleAppAuth, applyAppTokenMigrations, verifyAppTokenBearer } from './web/routes/app-auth.js'
import { tryHandleShowcase, applyShowcaseMigrations, verifyShowcaseJwtBearer, isShowcaseAllowedPath } from './web/routes/showcase.js'
import { tryHandleJournal, applyJournalMigrations } from './web/routes/journal.js'
import { tryHandleWorkout } from './web/routes/workout.js'
import { tryHandleRpg, applyRpgMigrations } from './web/routes/rpg.js'
import { tryHandleAppCalendar } from './web/routes/app-calendar.js'
import { tryHandleVoice } from './web/routes/voice.js'
import { isPublicApiPath } from './web/public-paths.js'
import { tryHandleStatic } from './web/routes/static.js'
import { tryHandleDashboardNew } from './web/routes/dashboard-new.js'
import type { RouteContext } from './web/routes/types.js'

const WEB_DIR = join(PROJECT_ROOT, 'web')
const DASHBOARD_NEW_DIST = join(PROJECT_ROOT, 'dashboard-new', 'dist')

function ensureDirs() {
  mkdirSync(AGENTS_BASE_DIR, { recursive: true })
}

export function startWebServer(port = 3420): http.Server {
  // SECURITY: Server binds to 127.0.0.1 (see bindServer below -- BOTH the normal
  // and the port-reclaim path go through it, card SEC/a805f9f0). The allowed
  // browser origins mirror that -- anything else is rejected to prevent CSRF
  // from malicious websites the user may visit while the dashboard is running.
  ensureDirs()

  const DASHBOARD_TOKEN = loadOrCreateDashboardToken()
  // Seed the in-memory token the auth middleware checks. The middleware reads it
  // via getDashboardToken() (not this const) so the admin rotate-token endpoint
  // can swap it at runtime without a restart. DASHBOARD_TOKEN is only used for
  // the one-time startup access message below.
  initDashboardToken(DASHBOARD_TOKEN)
  // Chad #5: surface the from_agent enforcement state at boot so an env-less
  // restart that silently flips it OFF is visible in the logs, never invisible.
  logFromBindingStatus((line) => logger.info(line))
  const allowedOrigins = new Set([
    `http://localhost:${port}`,
    `http://127.0.0.1:${port}`,
    ...( WEB_HOST !== 'localhost' && WEB_HOST !== '127.0.0.1' ? [`http://${WEB_HOST}:${port}`] : []),
    ...(DASHBOARD_PUBLIC_URL ? [DASHBOARD_PUBLIC_URL.replace(/\/$/, '')] : []),
  ])
  const isSafeMethod = (m: string) => m === 'GET' || m === 'HEAD' || m === 'OPTIONS'

  // Per-IP rate limiting (defence-in-depth; the dashboard is tailnet-only, so
  // this guards against token brute-force and accidental request storms, not
  // public-scale traffic). Two tiers keyed by the UNSPOOFABLE socket peer (see
  // rateLimitKey -- NOT the X-Forwarded-For-derived sourceIp, which a local
  // process could forge to mint unlimited buckets and evade the limiter):
  //   - strict: POST /api/auth/login -- anti-brute-force (~5/min)
  //   - lenient: every other /api/* call (~100/10s burst)
  // The long-lived SSE pane stream and static assets are never rate-limited.
  const loginLimiter = createRateLimiter({ capacity: 5, refillPerSec: 5 / 60 })
  const apiLimiter = createRateLimiter({ capacity: 100, refillPerSec: 10 })
  // Bound memory under a churn of distinct client IPs; prune idle buckets.
  const rateLimitPruneInterval = setInterval(() => {
    loginLimiter.prune()
    apiLimiter.prune()
  }, 5 * 60 * 1000)
  if (typeof rateLimitPruneInterval.unref === 'function') rateLimitPruneInterval.unref()
  // Resolve the request origin (remote-vs-local + client IP) for the AC8 audit
  // tag ONLY. Honours the first hop of X-Forwarded-For set by the Tailscale
  // Serve proxy; falls back to the socket peer for direct loopback. ADVISORY --
  // see classifyRequestOrigin: XFF is spoofable by a local process, so this is
  // never used for authz or rate-limiting.
  const reqOrigin = (req: http.IncomingMessage) =>
    classifyRequestOrigin(req.headers['x-forwarded-for'], req.socket.remoteAddress)
  // Rate-limit bucket key: the unspoofable socket peer, deliberately independent
  // of X-Forwarded-For (see rateLimitKey).
  const limiterKey = (req: http.IncomingMessage): string => rateLimitKey(req.socket.remoteAddress)

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://localhost:${port}`)
    const path = url.pathname
    const method = req.method || 'GET'

    const origin = req.headers.origin
    if (origin && allowedOrigins.has(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin)
      res.setHeader('Vary', 'Origin')
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS')
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type')
    }
    // Resolve the forwarded scheme up front so the security headers (HSTS) and
    // the Secure cookie flag agree. Tailscale Serve terminates TLS and forwards
    // X-Forwarded-Proto; a direct loopback hit is plain HTTP.
    const forwardedProto = String(req.headers['x-forwarded-proto'] ?? '').split(',')[0].trim()
    const isHttps = forwardedProto === 'https' || (req.socket as { encrypted?: boolean }).encrypted === true
    // Apply security response headers (HSTS over HTTPS) to every response,
    // including OPTIONS preflights and the early CSRF/rate-limit rejections.
    for (const [name, value] of Object.entries(securityHeaders({ isHttps }))) {
      res.setHeader(name, value)
    }

    if (method === 'OPTIONS') { res.writeHead(204); res.end(); return }

    // Block state-changing requests from browsers running on foreign origins.
    // Same-origin fetches from the dashboard don't set Origin on some browsers, so we
    // accept requests where Origin is absent OR whitelisted. Requests carrying a foreign
    // Origin are rejected outright (this is the primary CSRF defence).
    if (!isSafeMethod(method) && origin && !allowedOrigins.has(origin)) {
      res.writeHead(403, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'Origin not allowed' }))
      return
    }

    // Per-IP rate limiting (before the auth gate, so brute-force attempts are
    // throttled even when they carry no/invalid credentials). Skips the
    // long-lived SSE pane stream and non-/api static assets.
    if (path.startsWith('/api/') && !isSseStreamPath(path)) {
      const ip = limiterKey(req)
      const isLogin = method === 'POST' && path === '/api/auth/login'
      const limiter = isLogin ? loginLimiter : apiLimiter
      const verdict = limiter.allow(ip)
      if (!verdict.allowed) {
        res.writeHead(429, {
          'Content-Type': 'application/json',
          'Retry-After': String(Math.ceil(verdict.retryAfterMs / 1000)),
        })
        res.end(JSON.stringify({ error: 'rate limited' }))
        return
      }
    }

    // Auth gate: every /api/* route requires EITHER a valid HttpOnly session
    // cookie (browser UI, set via POST /api/auth/login) OR a bearer token in the
    // Authorization header (scripts/curl, backward-compat). Exceptions: the
    // auth-status probe (so the client can tell whether it needs to prompt the
    // user), the login/logout endpoints themselves, and GET requests for avatar
    // images (loaded via <img src> which can't carry headers).
    const cookies = parseCookies(req.headers.cookie)
    const sessionValue = cookies[SESSION_COOKIE_NAME]
    const hasValidSession = () => verifySession(sessionValue).valid
    const hasValidBearer = () => checkBearerToken(req.headers.authorization, getDashboardToken())

    // Login: exchange the access token for a session cookie. Public (it IS the
    // authentication step), but rate-limited only by the token check itself.
    if (path === '/api/auth/login' && method === 'POST') {
      // Two accepted credential shapes, either mints the same session cookie:
      //   { token }                -> the high-entropy bearer token (scripts, recovery)
      //   { username, password }   -> the operator's password login (browser, any device)
      let token = ''
      let username = ''
      let password = ''
      try {
        const raw = (await readBody(req, { maxBytes: 4096 })).toString('utf-8')
        if (raw) {
          const parsed = JSON.parse(raw)
          token = parsed.token ?? ''
          username = parsed.username ?? ''
          password = parsed.password ?? ''
        }
      } catch { /* leave all empty -> rejected below */ }
      const lo = reqOrigin(req)
      const tokenOk = token !== '' && checkBearerToken(`Bearer ${token}`, getDashboardToken())
      const passwordOk = (username !== '' || password !== '') && verifyPassword(username, password)
      const usedPassword = username !== '' || password !== ''
      if (!tokenOk && !passwordOk) {
        // AC8: tag the audit trail remote/local + source IP + which credential
        // shape was attempted. A rejected login from a remote IP is the signal
        // worth watching once the dashboard is reachable off-box.
        logger.warn(
          { remote: lo.remote, sourceIp: lo.sourceIp, method: usedPassword ? 'password' : 'token' },
          'dashboard login rejected (bad credentials)',
        )
        res.writeHead(401, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'Invalid credentials' }))
        return
      }
      logger.info(
        { remote: lo.remote, sourceIp: lo.sourceIp, method: passwordOk ? 'password' : 'token' },
        'dashboard login ok',
      )
      const cookie = [
        `${SESSION_COOKIE_NAME}=${createSession()}`,
        'HttpOnly', 'SameSite=Strict', 'Path=/', `Max-Age=${SESSION_MAX_AGE_SECONDS}`,
        ...(isHttps ? ['Secure'] : []),
      ].join('; ')
      res.setHeader('Set-Cookie', cookie)
      return json(res, { ok: true })
    }
    // Logout: revoke this session and clear the cookie.
    if (path === '/api/auth/logout' && method === 'POST') {
      revokeSession(sessionValue)
      res.setHeader('Set-Cookie', `${SESSION_COOKIE_NAME}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${isHttps ? '; Secure' : ''}`)
      return json(res, { ok: true })
    }
    const isPublicApi = isPublicApiPath(path, method)
    if (path === '/api/auth/status' && method === 'GET') {
      // `passwordLogin` lets the login UI pick its form: show username+password
      // fields when credentials are configured, else fall back to token-paste.
      // It reveals only that SOME credential exists, never the username itself.
      return json(res, {
        authenticated: hasValidSession() || hasValidBearer(),
        passwordLogin: hasPasswordCredentials(),
      })
    }
    // The live pane SSE stream is consumed via EventSource, which cannot set an
    // Authorization header. Same-origin EventSource sends the HttpOnly session
    // cookie automatically (withCredentials:true on the client), so the cookie
    // path below authenticates it -- no token in the URL. The legacy ?token=
    // query fallback was removed (card 32bcf962) so the root-equivalent token
    // never appears in a URL (shell history, proxy/access logs, address bar).
    // Token-resolved caller identity. Public/static paths fall through with an
    // anonymous, scope-less placeholder; gated /api routes resolve a real
    // identity (operator for the shared token / browser session, or a per-agent
    // identity for a registered token) and 401 on anything unresolved.
    let identity: AgentIdentity = { agentId: '', scopes: [], source: 'agent' }
    if (path.startsWith('/api/') && !isPublicApi) {
      const gate = resolveRequestIdentity({
        hasSession: hasValidSession(),
        bearer: extractBearer(req.headers.authorization),
        db: getDb(),
        sharedToken: getDashboardToken(),
        now: Date.now(),
        isWrite: !isSafeMethod(method),
      })
      if (!gate.pass) {
        // App-token fallback: try the bearer as a 90-day JWT issued via
        // POST /api/auth/app-token (Phase 0B, card 61df322a). Runs ONLY after
        // the primary gate fails so the hot-path (session/agent-token) is not
        // slowed by crypto on every request.
        const bearer = extractBearer(req.headers.authorization)
        const appIdentity = verifyAppTokenBearer(bearer)
        if (appIdentity) {
          identity = appIdentity
        } else {
          // Showcase share-JWT fallback: a 24h token minted via POST
          // /api/showcase/token grants showcase-read-only scope only.
          // SEC-114 fix #2: enforce path isolation here, at the GATE, before
          // the request reaches any route handler. A showcase JWT may ONLY
          // access /api/showcase/* -- any other path is a scope escalation.
          // Failing closed (403) prevents journal/workout/push data leakage.
          const showcaseIdentity = verifyShowcaseJwtBearer(bearer)
          if (showcaseIdentity) {
            if (!isShowcaseAllowedPath(path)) {
              res.writeHead(403, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ error: 'Forbidden: showcase token is restricted to /api/showcase/*' }))
              return
            }
            identity = showcaseIdentity
          } else {
            const uo = reqOrigin(req)
            logger.warn({ remote: uo.remote, sourceIp: uo.sourceIp, path }, 'dashboard request unauthorized')
            res.writeHead(gate.status, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: 'Unauthorized' }))
            return
          }
        }
      } else {
        identity = gate.identity
      }
    }

    try {
      const routeCtx: RouteContext = { req, res, path, method, url, identity }

      if (await tryHandleProfiles(routeCtx)) return
      if (await tryHandleMessages(routeCtx)) return
      if (await tryHandleDailyLog(routeCtx)) return
      if (await tryHandleMemories(routeCtx)) return
      if (await tryHandleMigrate(routeCtx)) return
      if (await tryHandleKanban(routeCtx)) return
      if (await tryHandleKanbanCfd(routeCtx)) return
      if (await tryHandleKanbanSla(routeCtx)) return
      if (await tryHandleKanbanQuery(routeCtx)) return
      if (await tryHandlePipelineRealityGate(routeCtx)) return
      if (await tryHandleTodos(routeCtx)) return
      if (await tryHandleSchedules(routeCtx)) return
      if (await tryHandleLifeRpg(routeCtx)) return
      if (await tryHandleConnectors(routeCtx)) return
      if (await tryHandleAgentsSkills(routeCtx)) return
      if (await tryHandleSkills(routeCtx)) return
      if (await tryHandleAgentTerminal(routeCtx)) return
      if (await tryHandleEvents(routeCtx)) return
      if (await tryHandleAgentActions(routeCtx)) return
      if (await tryHandleAgentTaskState(routeCtx)) return
      if (await tryHandleAgentCheckpoint(routeCtx)) return
      if (await tryHandleAgentContinuityBudget(routeCtx)) return
      if (await tryHandleShutdownMarker(routeCtx)) return
      if (await tryHandleAgentCategories(routeCtx)) return
      if (await tryHandleAdmin(routeCtx)) return
      if (await tryHandleAck(routeCtx)) return
      if (await tryHandleAgents(routeCtx, WEB_DIR)) return
      if (await tryHandleMarveen(routeCtx, WEB_DIR)) return
      if (await tryHandleBackgroundTasks(routeCtx)) return
      if (await tryHandleRecall(routeCtx)) return
      if (await tryHandleOverview(routeCtx)) return
      if (await tryHandleUpdates(routeCtx)) return
      if (await tryHandleStatus(routeCtx)) return
      if (await tryHandleAutonomy(routeCtx)) return
      if (await tryHandleTokenUsage(routeCtx)) return
      if (await tryHandleUsage(routeCtx)) return
      if (await tryHandleIdeas(routeCtx)) return
      if (await tryHandleToolLog(routeCtx)) return
      if (await tryHandleTelemetry(routeCtx)) return
      if (await tryHandleCodetree(routeCtx)) return
      if (await tryHandleRgb(routeCtx)) return
      if (await tryHandleRun(routeCtx)) return
      if (await tryHandleGateBoard(routeCtx)) return
      if (await tryHandleGate(routeCtx)) return
      if (await tryHandleGithub(routeCtx)) return
      if (await tryHandleReleaseFreeze(routeCtx)) return
      if (await tryHandlePublicDigest(routeCtx)) return
      if (await tryHandleAnalytics(routeCtx)) return
      if (await tryHandleRules(routeCtx)) return
      if (await tryHandleResearchSearch(routeCtx)) return
      if (await tryHandleNotify(routeCtx)) return
      if (await tryHandleGmailLabelHealth(routeCtx)) return
      if (await tryHandleGithubSearch(routeCtx)) return
      if (await tryHandleBondSrs(routeCtx)) return
      if (await tryHandleHibikiNutrition(routeCtx)) return
      if (await tryHandleGuardEvents(routeCtx)) return
      if (await tryHandleFleet(routeCtx)) return
      if (await tryHandleCurator(routeCtx)) return
      if (await tryHandleMetrics(routeCtx)) return
      if (await tryHandleHealthIngest(routeCtx)) return
      if (await tryHandleHealthIngestRaw(routeCtx)) return
      if (await tryHandleZeppFreshness(routeCtx)) return
      if (await tryHandleZeppAnomalies(routeCtx)) return
      if (await tryHandleMedia(routeCtx)) return
      if (await tryHandlePush(routeCtx)) return
      if (await tryHandleAppAuth(routeCtx)) return
      if (await tryHandleShowcase(routeCtx)) return
      if (await tryHandleRpg(routeCtx)) return
      if (await tryHandleJournal(routeCtx)) return
      if (await tryHandleWorkout(routeCtx)) return
      if (await tryHandleAppCalendar(routeCtx)) return
      if (await tryHandleVoice(routeCtx)) return
      // ROOT FLIP (card 2d70c06e): dashboard-new SPA now serves '/'. /v2 -> / redirect.
      // tryHandleStatic (legacy web/) kept as unreachable fallback; can be removed later.
      if (tryHandleDashboardNew(routeCtx, DASHBOARD_NEW_DIST)) return
      if (await tryHandleStatic(routeCtx, WEB_DIR)) return

      res.writeHead(404)
      res.end('Not found')
    } catch (err) {
      logger.error({ err }, 'Web szerver hiba')
      json(res, { error: 'Szerver hiba' }, 500)
    }
  })

  server.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code === 'EADDRINUSE') {
      // Try to reclaim the port only if the listener is another node/dashboard
      // process owned by us. Blind `lsof -ti | xargs kill -9` would take down
      // whatever happens to be on the port (e.g. an unrelated dev server),
      // and under launchd it also race-kills the not-yet-dead predecessor.
      logger.warn({ port }, 'Web port foglalt, probalok felszabaditani...')
      try {
        const pidsRaw = execSync(`lsof -ti :${port} 2>/dev/null || true`, { timeout: 3000, encoding: 'utf-8' }).trim()
        const pids = pidsRaw.split('\n').map(s => s.trim()).filter(Boolean).map(Number).filter(n => Number.isFinite(n) && n > 0)
        const uid = typeof process.getuid === 'function' ? process.getuid() : null
        const victims: number[] = []
        for (const pid of pids) {
          if (pid === process.pid) continue
          let cmd = ''
          try {
            cmd = execFileSync('/bin/ps', ['-p', String(pid), '-o', 'comm='], { timeout: 2000, encoding: 'utf-8' }).trim()
          } catch { continue }
          if (uid !== null) {
            try {
              const ownerUid = parseInt(execFileSync('/bin/ps', ['-p', String(pid), '-o', 'uid='], { timeout: 2000, encoding: 'utf-8' }).trim(), 10)
              if (Number.isFinite(ownerUid) && ownerUid !== uid) continue
            } catch { continue }
          }
          if (!/node|tsx/i.test(cmd)) {
            logger.warn({ port, pid, cmd }, 'Port held by non-node process -- refusing to kill')
            continue
          }
          victims.push(pid)
        }
        for (const pid of victims) {
          try { process.kill(pid, 'SIGTERM') } catch { /* already gone */ }
        }
        if (victims.length) {
          setTimeout(() => {
            for (const pid of victims) {
              try {
                process.kill(pid, 0)
                try { process.kill(pid, 'SIGKILL') } catch { /* gone */ }
              } catch { /* gone */ }
            }
            // Card SEC/a805f9f0: same host scope as the normal bind below. A
            // host-less listen() here would silently promote the dashboard from
            // loopback-only to every-interface on a port collision.
            bindServer(server, port, WEB_HOST, bound => {
              logger.warn({ port, address: bound?.address, family: bound?.family },
                'Web dashboard re-bound after port reclaim')
            })
          }, 1500)
        } else {
          logger.error({ port }, 'Port foglalt de nem talaltunk felszabadithato node processt -- kilepes')
          process.exit(1)
        }
      } catch (e) {
        logger.error({ err: e }, 'Port-reclaim failed')
      }
    } else {
      logger.error({ err }, 'Web szerver hiba')
    }
  })

  bindServer(server, port, WEB_HOST, bound => {
    // Log the binding we actually got, not the one we asked for: "we are on
    // loopback" is a security premise other cards lean on (SEC/0fd4dbd8), and it
    // should be a measurement in the log, not an assumption about which branch ran.
    logger.info({ port, address: bound?.address, family: bound?.family },
      `Web dashboard: http://localhost:${port}`)
    // Do NOT log the bearer token: launchd/journal/pipe captures of the
    // structured log would otherwise carry a root-equivalent credential.
    // Print the access instructions to stderr (interactive terminal only, not the
    // pino stream). The token is on its OWN line and never in the URL, so a
    // pasted/logged URL cannot leak the credential.
    process.stderr.write(buildDashboardAccessMessage(port, DASHBOARD_TOKEN, DASHBOARD_PUBLIC_URL))
  })

  const routerInterval = startMessageRouter()
  logger.info('Agent message router started (5s poll)')

  // Fold/cap the append-only delivery sentinel trails once at boot (card
  // 681f99b0 / A2), BEFORE the clear-observer reads the pending-ack file: drop
  // collapsed pending+cleared pairs, reconcile terminal-status acks (dampens the
  // A3 restart-window false escalation), and size-cap the abandonment trail.
  // Non-fatal: each step is wrapped so it never blocks startup.
  compactDeliverySentinelsOnBoot()
  const sentinelMaintenanceInterval = startDeliverySentinelMaintenance()
  logger.info('Delivery sentinel maintenance started (60min rotation)')
  // df9d4686: periodic TRUNCATE checkpoint so the noa.db -wal file cannot stay
  // stuck at a historical peak (health-check / CI timeout FPs). Unref'd + fail-open.
  startWalMaintenance()
  logger.info('WAL checkpoint maintenance started (15min TRUNCATE, df9d4686)')
  // P0 telemetry nightly rollup (card 8b3b0408): in-process deterministic timer
  // (NOT a scheduled_tasks agent-wake). Ticks every 30min; the per-UTC-day guard
  // runs the rollup+purge at most once/day in the post-02:00 UTC window. Unref'd
  // + fail-open. today-cutoff (yesterday rollup, purge beforeDay=today) prevents
  // rolling up the partial current day.
  startTelemetryRollupTimer(getDb)
  logger.info('Telemetry rollup timer started (30min tick, ~02:00 UTC/day, card 8b3b0408)')
  // Boot timestamp for delivery-ack-cli escalation boot-grace (card 4beb20b7).
  try {
    writeFileSync(SERVER_BOOT_AT_PATH, String(Date.now()))
  } catch (err) {
    logger.warn({ err }, 'delivery-ack: failed to write server-boot-at (non-fatal)')
  }

  // Delivery ACK clear-observer (card 1a99b7e2): watches recipient panes and
  // clears a pending-ack once the recipient engages (busy = our injected turn
  // started). Naturally inert until a sender opts into ack_expected (the trail
  // file is absent otherwise); the out-of-band escalation is the gated part.
  const ackObserverInterval = startAckClearObserver()
  logger.info('Delivery ACK clear-observer started (5s poll)')

  // Kanban schema migration (card 65afc67e): additive priority_score column +
  // someday->icebox parked-lane reconcile + bucket-centre backfill. Idempotent.
  applyKanbanMigrations()
  logger.info('Kanban migrations applied (priority_score + icebox lane)')

  // Memory provenance migration (card 8ec56f1f): additive source column.
  // DEFAULT 'legacy' marks all pre-existing rows; idempotent via try/catch.
  applyMemoryMigrations()
  logger.info('Memory migrations applied (source provenance column)')

  // Analytics snapshot storage (card 54df4c8f, A-layer): additive analytics_snapshots
  // table + index. Idempotent CREATE IF NOT EXISTS so a live noa.db gains the table
  // on the next boot without a destructive rebuild.
  applyAnalyticsMigrations()
  logger.info('Analytics migrations applied (analytics_snapshots)')
  applyRuleMigrations()
  logger.info('Rule engine migrations applied (kanban_rules, DASH-031)')
  applyResearchFtsMigrations()
  logger.info('Research FTS migrations applied (research_fts, MEM-012)')

  // Checkpoint durability mirror (memory-continuity Phase 1, S3): additive
  // agent_checkpoints table (noa.db) so an FS wipe still recovers the freshest
  // unconsumed per-agent checkpoint. Idempotent CREATE IF NOT EXISTS in the real
  // startup path (NOT fixture-only) -> a live noa.db gains it on the next boot.
  applyCheckpointMigrations()
  logger.info('Checkpoint migrations applied (agent_checkpoints, S3)')

  applyMediaMigrations()
  logger.info('Media migrations applied (media_items)')

  applyPushMigrations()
  logger.info('Push migrations applied (push_subscriptions)')

  applyAppTokenMigrations()
  logger.info('App-token migrations applied (app_tokens)')

  applyShowcaseMigrations()
  logger.info('Showcase migrations applied (showcase_tokens)')

  applyRpgMigrations()
  logger.info('RPG migrations applied (xp_events, achievements)')

  applyJournalMigrations()
  logger.info('Journal migrations applied (journal_entries)')

  // Boot-smoke mode (NOA_BOOT_SMOKE, index.ts) must start NO scheduler per its
  // documented contract -- gate on the same flag (card 29a07a64, Finding A).
  const scheduleInterval = maybeStartScheduleRunner()
  logger.info(scheduleInterval ? 'Schedule runner started (60s poll)' : 'Schedule runner SKIPPED (boot-smoke mode)')

  // Claude usage refresher (card 7fe5662f). Dormant behind the feature-flag:
  // with no store/.claude-session file it is a no-op that leaves the cache in
  // feature-absent, so /api/usage/current serves 503 and the panel stays hidden.
  const usageRefresherInterval = startUsageRefresher()
  logger.info('Claude usage refresher started (15min poll, 10s boot offset) -- dormant until store/.claude-session is provided')

  const pluginMonitorInterval = startChannelPluginMonitor()
  logger.info('Channel plugin health monitor started (60s poll)')

  // Userbot inbound-probe (gold-standard deafness detector). Safe no-op until
  // the prober session file + allowlist are configured. Wrapped so a failure
  // never crashes server startup.
  try {
    startInboundProber()
  } catch (err) {
    logger.warn({ err }, 'Inbound prober failed to start')
  }

  const channelHealthInterval = startChannelHealthMonitor()
  logger.info('Channel MCP health monitor started (60s poll, 45s offset)')

  // Close the post-restart mute window: the health monitor's first tick is ~45s
  // out and the standalone watchdog is on a 5-min cadence, so a dashboard
  // restart that killed the orchestrator's Telegram MCP stdio child would leave
  // Genesis mute until then (Boss had to run /mcp by hand after the 2026-06-09
  // deploy). Fire ONE immediate orchestrator recovery shortly after boot --
  // idempotent (no-op when the pipe is healthy), fire-and-forget, and serialised
  // against the standalone watchdog by the wedge-safe idle gate. unref() so it
  // never holds the process open during a fast shutdown.
  const bootRecoveryTimer = setTimeout(() => {
    recoverOrchestratorPipeOnce().then(
      ({ verdict, recovered }) => {
        if (verdict === 'dead') logger.info({ recovered }, 'Boot orchestrator pipe-recovery: dead pipe, drove recovery')
      },
      (err) => logger.warn({ err }, 'Boot orchestrator pipe-recovery failed'),
    )
  }, 10_000)
  bootRecoveryTimer.unref()

  const stuckInputInterval = startStuckInputWatcher()
  logger.info('Stuck-input watcher started (15s poll, 20s offset)')

  const stuckToolCallInterval = startStuckToolCallWatcher()
  logger.info('Stuck-tool-call watcher started (30s poll, 35s offset)')

  const wedgedQueueInterval = startWedgedQueueWatcher()
  logger.info('Wedged-queue watcher started (60s poll, 50s offset)')

  const reauthHealerInterval = startReauthHealer()
  if (reauthHealerInterval) logger.info('Reauth healer started (3min poll, 90s offset)')

  const autoRestartInterval = startAutoRestartRunner()
  logger.info('Auto-restart runner started (60s poll, 40s offset)')

  const sessionSizeInterval = startSessionSizeWatcher()
  logger.info('Session-size watcher started (10min poll, 5min offset)')

  const tmuxTitleInterval = startTmuxTitleWatcher()
  logger.info('tmux-title watcher started (30s poll) -- per-agent window title = id + state + ctx%')

  const agentStatusInterval = startAgentStatusWatcher()
  logger.info('Agent-status watcher started (2.5s poll, 7s offset) -- pushes agent-status SSE on a stabilised activity transition')

  const supervisorSentinelInterval = startSupervisorSentinel()
  logger.info('Supervisor sentinel started (60s poll, 60s offset) -- who-watches-the-watcher')

  const updateCheckerInterval = startUpdateChecker()
  logger.info('Update checker started (15min poll)')

  // Warm the MCP list cache so the Connectors page reflects claude.ai OAuth
  // connectors on first load. 30s delay lets the main-channels session settle
  // first so the telegram plugin's single-poller token is claimed before
  // `claude mcp list` spawns it for a health check.
  startMcpListChecker()
  logger.info('MCP list cache warmup scheduled (30s delay, manual refresh only)')

  // Warm the Marveen bot username cache so /api/marveen returns @username on
  // the first dashboard load. Re-fetched lazily otherwise.
  refreshMarveenBotUsername().catch(() => {})

  // Backfill the shared hooks into existing agents' settings.json: the full
  // template block for permissions-only agents, or a targeted merge of the
  // SessionStart memory auto-inject hook for agents that already have a hooks
  // block (those are skipped by the all-or-nothing seed and would otherwise
  // never receive a hook added to the template after they were scaffolded).
  try {
    const patched: string[] = []
    for (const agentName of listAgentNames()) {
      if (ensureAgentHooks(agentName)) patched.push(agentName)
    }
    if (patched.length) logger.info({ patched }, 'Agent hooks backfilled into settings.json')
  } catch (err) {
    logger.warn({ err }, 'Agent hook backfill skipped')
  }

  try {
    ensureDefaultScheduledTasks()
    logger.info('Default scheduled tasks seeded')
  } catch (err) {
    logger.warn({ err }, 'Scheduled tasks seed skipped')
  }

  try {
    sweepOrphanedBackgroundTasks()
  } catch (err) {
    logger.warn({ err }, 'Background task sweep skipped')
  }

  try {
    const swept = sweepOrphanTaskStates(Date.now())
    if (swept > 0) logger.info({ swept }, 'Orphan agent task-state records swept')
  } catch (err) {
    logger.warn({ err }, 'Task-state orphan sweep skipped')
  }

  const origClose = server.close.bind(server)
  server.close = (cb?: (err?: Error) => void) => {
    clearTimeout(bootRecoveryTimer)
    clearInterval(supervisorSentinelInterval)
    clearInterval(routerInterval)
    clearInterval(ackObserverInterval)
    clearInterval(sentinelMaintenanceInterval)
    if (scheduleInterval) clearInterval(scheduleInterval)
    clearInterval(usageRefresherInterval)
    if (pluginMonitorInterval) clearInterval(pluginMonitorInterval)
    clearInterval(channelHealthInterval)
    clearInterval(stuckInputInterval)
    clearInterval(stuckToolCallInterval)
    clearInterval(wedgedQueueInterval)
    if (reauthHealerInterval) clearInterval(reauthHealerInterval)
    clearInterval(autoRestartInterval)
    clearInterval(sessionSizeInterval)
    clearInterval(tmuxTitleInterval)
    clearInterval(agentStatusInterval)
    clearInterval(updateCheckerInterval)
    clearInterval(rateLimitPruneInterval)
    return origClose(cb)
  }

  return server
}
