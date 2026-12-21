package io.github.zhangshaozaici.geminiovo.mcp;

import com.google.gson.Gson;
import com.google.gson.GsonBuilder;
import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import io.github.zhangshaozaici.geminiovo.storage.HomePaths;

import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.io.UncheckedIOException;
import java.net.BindException;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.URI;
import java.net.URLDecoder;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.security.SecureRandom;
import java.util.ArrayList;
import java.util.Base64;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Semaphore;

/**
 * In-process local MCP Streamable HTTP (2025-11-25) endpoint.
 *
 * Security invariants:
 * - Strictly binds to 127.0.0.1 loopback only.
 * - Rejects non-loopback Host headers (403) and non-loopback Origin headers (403).
 * - Requires Authorization: Bearer <token> on /mcp, or valid capability path /mcp/<token> (401).
 * - Enforces single writable controller session via MCP-Session-Id (409 CONTROLLER_CONFLICT).
 * - Supports MCP 2025-11-25 OAuth 2.1 loopback authorization code + PKCE S256 flow.
 * - Never touches live Minecraft objects on HTTP worker threads; delegates to ToolDispatcher.
 */
public final class LocalMcpEndpoint {
    public static final String MCP_PROTOCOL_VERSION = "2025-11-25";
    public static final int DEFAULT_MCP_PORT = 38472;
    public static final int MAX_CONCURRENT_BLOCKING_POLLS = EventCursor.MAX_CONCURRENT_BLOCKING_POLLS;
    public static final long LONG_POLL_BUSY_RETRY_AFTER_MS = EventCursor.DEFAULT_RETRY_AFTER_MS;

    private static final long CSRF_TTL_MS = 5 * 60_000L;
    private static final long AUTH_CODE_TTL_MS = 2 * 60_000L;
    private static final int MAX_OAUTH_CLIENTS = 64;
    private static final int MAX_PENDING_AUTH = 128;
    private static final int MAX_AUTH_CODES = 128;

    private static final Gson GSON = new GsonBuilder().serializeNulls().create();

    private static final Set<String> READ_ONLY_TOOLS = Set.of(
        "companion_status",
        "observe",
        "plan_query",
        "get_events"
    );

    public interface ToolDispatcher {
        List<Map<String, Object>> listToolDefinitions();
        Map<String, Object> callTool(String toolName, JsonObject args);

        default Map<String, Object> onLongPollBusy(JsonObject args) {
            long after = 0L;
            if (args != null && args.has("after") && !args.get("after").isJsonNull()) {
                try {
                    after = Math.max(0L, args.get("after").getAsLong());
                } catch (Exception ignored) {
                }
            }
            Map<String, Object> out = new LinkedHashMap<>();
            out.put("ok", true);
            out.put("cursor", after);
            out.put("events", List.of());
            out.put("long_poll_busy", true);
            out.put("retry_after_ms", LONG_POLL_BUSY_RETRY_AFTER_MS);
            return out;
        }
    }

    public interface HarnessDispatcher {
        Map<String, Object> handleScenario(String action, JsonObject params);
    }

    private record OAuthClient(String clientId, String clientName, List<String> redirectUris) {}

    private record PendingAuthRequest(
        String clientId,
        String clientName,
        String redirectUri,
        String codeChallenge,
        String state,
        long expiresAtMs
    ) {}

    private record AuthCodeEntry(
        String clientId,
        String redirectUri,
        String codeChallenge,
        long expiresAtMs
    ) {}

    private final ToolDispatcher toolDispatcher;
    private final HarnessDispatcher harnessDispatcher;
    private final boolean harnessEnabled;
    private final String modVersion;
    private final HomePaths homePaths;
    private final String instanceId;
    private volatile String token;

    private HttpServer httpServer;
    private ExecutorService executor;
    private int boundPort = -1;

    private final Set<String> activeSessions = ConcurrentHashMap.newKeySet();
    private final Semaphore blockingPollPermits = new Semaphore(MAX_CONCURRENT_BLOCKING_POLLS);
    private volatile String writableControllerSessionId = null;

    private final Map<String, OAuthClient> oauthClients = new LinkedHashMap<>(16, 0.75f, false) {
        @Override
        protected boolean removeEldestEntry(Map.Entry<String, OAuthClient> eldest) {
            return size() > MAX_OAUTH_CLIENTS;
        }
    };
    private final ConcurrentHashMap<String, PendingAuthRequest> pendingAuthRequests = new ConcurrentHashMap<>();
    private final ConcurrentHashMap<String, AuthCodeEntry> authCodes = new ConcurrentHashMap<>();

    public LocalMcpEndpoint(
        ToolDispatcher toolDispatcher,
        HarnessDispatcher harnessDispatcher,
        boolean harnessEnabled,
        String modVersion
    ) {
        this(toolDispatcher, harnessDispatcher, harnessEnabled, modVersion, null);
    }

    public LocalMcpEndpoint(
        ToolDispatcher toolDispatcher,
        HarnessDispatcher harnessDispatcher,
        boolean harnessEnabled,
        String modVersion,
        HomePaths homePaths
    ) {
        this.toolDispatcher = toolDispatcher;
        this.harnessDispatcher = harnessDispatcher;
        this.harnessEnabled = harnessEnabled;
        this.modVersion = modVersion;
        this.homePaths = homePaths;
        this.instanceId = UUID.randomUUID().toString();
        this.token = loadOrCreateToken(homePaths);
    }

    public synchronized String rotateToken() throws IOException {
        String newToken = generateSecureToken();
        if (homePaths != null) {
            saveTokenAtomic(homePaths, newToken);
        }
        this.token = newToken;
        activeSessions.clear();
        writableControllerSessionId = null;
        return newToken;
    }

    public synchronized void start() throws IOException {
        if (httpServer != null) return;
        InetAddress loopback = InetAddress.getByName("127.0.0.1");
        String portProp = System.getProperty("geminiovo.mcp.port");
        if (portProp != null && !portProp.isBlank()) {
            int requestedPort = Integer.parseInt(portProp.trim());
            httpServer = HttpServer.create(new InetSocketAddress(loopback, requestedPort), 32);
        } else {
            try {
                httpServer = HttpServer.create(new InetSocketAddress(loopback, DEFAULT_MCP_PORT), 32);
            } catch (BindException busy) {
                httpServer = HttpServer.create(new InetSocketAddress(loopback, 0), 32);
            }
        }
        boundPort = httpServer.getAddress().getPort();

        executor = Executors.newFixedThreadPool(4, r -> {
            Thread t = new Thread(r, "geminiovo-mcp-http");
            t.setDaemon(true);
            return t;
        });
        httpServer.setExecutor(executor);

        httpServer.createContext("/mcp", this::handleMcp);
        httpServer.createContext("/acceptance/scenario", this::handleHarness);
        httpServer.createContext("/.well-known/", this::handleWellKnown);
        httpServer.createContext("/oauth/register", this::handleOAuthRegister);
        httpServer.createContext("/oauth/authorize", this::handleOAuthAuthorize);
        httpServer.createContext("/oauth/token", this::handleOAuthToken);
        httpServer.start();
    }

    public synchronized void stop() {
        if (httpServer != null) {
            httpServer.stop(0);
            httpServer = null;
        }
        if (executor != null) {
            executor.shutdownNow();
            executor = null;
        }
        activeSessions.clear();
        writableControllerSessionId = null;
        pendingAuthRequests.clear();
        authCodes.clear();
    }

    public int getPort() {
        return boundPort;
    }

    public String getUrl() {
        return "http://127.0.0.1:" + boundPort + "/mcp";
    }

    public String getPairUrl() {
        return "http://127.0.0.1:" + boundPort + "/mcp/" + token;
    }

    public String getMcpConfigJson() {
        Map<String, Object> serverEntry = new LinkedHashMap<>();
        serverEntry.put("url", getUrl());
        serverEntry.put("headers", Map.of("Authorization", "Bearer " + token));
        Map<String, Object> servers = new LinkedHashMap<>();
        servers.put("geminiovo", serverEntry);
        return GSON.toJson(Map.of("mcpServers", servers));
    }

    public String getHarnessUrl() {
        return "http://127.0.0.1:" + boundPort + "/acceptance/scenario";
    }

    public String getToken() {
        return token;
    }

    public String getInstanceId() {
        return instanceId;
    }

    public boolean isHarnessEnabled() {
        return harnessEnabled;
    }

    private void handleMcp(HttpExchange ex) throws IOException {
        try {
            if (!checkLoopbackHostAndOrigin(ex)) {
                return;
            }
            String path = ex.getRequestURI().getPath();
            if ("/mcp".equals(path)) {
                if (!checkBearerAuth(ex, true)) {
                    return;
                }
            } else if (path != null && path.startsWith("/mcp/")) {
                String pathToken = path.substring("/mcp/".length());
                if (pathToken.isEmpty() || pathToken.indexOf('/') >= 0) {
                    sendJson(ex, 404, Map.of("ok", false, "error_code", "NOT_FOUND"));
                    return;
                }
                if (!isTokenMatch(pathToken)) {
                    sendJson(ex, 401, Map.of("ok", false, "error_code", "UNAUTHORIZED", "message", "Invalid path token"));
                    return;
                }
            } else {
                sendJson(ex, 404, Map.of("ok", false, "error_code", "NOT_FOUND"));
                return;
            }

            String method = ex.getRequestMethod();
            if ("DELETE".equalsIgnoreCase(method)) {
                String sid = ex.getRequestHeaders().getFirst("MCP-Session-Id");
                if (sid != null) {
                    activeSessions.remove(sid);
                    synchronized (this) {
                        if (sid.equals(writableControllerSessionId)) {
                            writableControllerSessionId = null;
                        }
                    }
                }
                ex.sendResponseHeaders(204, -1);
                ex.close();
                return;
            }
            if (!"POST".equalsIgnoreCase(method)) {
                sendJson(ex, 405, Map.of("ok", false, "error_code", "METHOD_NOT_ALLOWED"));
                return;
            }

            String bodyStr = readBodyUtf8(ex);
            JsonObject rpc;
            try {
                rpc = JsonParser.parseString(bodyStr).getAsJsonObject();
            } catch (Exception parseEx) {
                sendJson(ex, 400, jsonRpcError(null, -32700, "Parse error", "INVALID_PARAMS"));
                return;
            }

            JsonElement idEl = rpc.get("id");
            String rpcMethod = rpc.has("method") && !rpc.get("method").isJsonNull()
                ? rpc.get("method").getAsString() : "";
            JsonObject params = rpc.has("params") && rpc.get("params").isJsonObject()
                ? rpc.getAsJsonObject("params") : new JsonObject();

            if (rpcMethod.startsWith("notifications/")) {
                ex.sendResponseHeaders(202, -1);
                ex.close();
                return;
            }

            switch (rpcMethod) {
                case "initialize" -> handleInitialize(ex, idEl);
                case "tools/list" -> {
                    Map<String, Object> result = Map.of("tools", toolDispatcher.listToolDefinitions());
                    sendJson(ex, 200, jsonRpcResult(idEl, result));
                }
                case "tools/call" -> handleToolCall(ex, idEl, params);
                case "ping" -> sendJson(ex, 200, jsonRpcResult(idEl, Map.of()));
                default -> sendJson(ex, 200, jsonRpcError(idEl, -32601, "Method not found: " + rpcMethod, "INVALID_PARAMS"));
            }
        } catch (Throwable t) {
            sendJson(ex, 500, Map.of("ok", false, "error_code", "INTERNAL_ERROR", "message", String.valueOf(t.getMessage())));
        }
    }

    private void handleWellKnown(HttpExchange ex) throws IOException {
        try {
            if (!checkLoopbackHostAndOrigin(ex)) {
                return;
            }
            if (!"GET".equalsIgnoreCase(ex.getRequestMethod())) {
                sendJson(ex, 405, Map.of("ok", false, "error_code", "METHOD_NOT_ALLOWED"));
                return;
            }
            String path = ex.getRequestURI().getPath();
            String base = "http://127.0.0.1:" + boundPort;
            if ("/.well-known/oauth-protected-resource".equals(path)
                || "/.well-known/oauth-protected-resource/mcp".equals(path)) {
                Map<String, Object> meta = new LinkedHashMap<>();
                meta.put("resource", getUrl());
                meta.put("authorization_servers", List.of(base));
                meta.put("bearer_methods_supported", List.of("header"));
                sendJson(ex, 200, meta);
                return;
            }
            if ("/.well-known/oauth-authorization-server".equals(path)) {
                Map<String, Object> meta = new LinkedHashMap<>();
                meta.put("issuer", base);
                meta.put("authorization_endpoint", base + "/oauth/authorize");
                meta.put("token_endpoint", base + "/oauth/token");
                meta.put("registration_endpoint", base + "/oauth/register");
                meta.put("response_types_supported", List.of("code"));
                meta.put("grant_types_supported", List.of("authorization_code"));
                meta.put("code_challenge_methods_supported", List.of("S256"));
                meta.put("token_endpoint_auth_methods_supported", List.of("none"));
                sendJson(ex, 200, meta);
                return;
            }
            sendJson(ex, 404, Map.of("ok", false, "error_code", "NOT_FOUND"));
        } catch (Throwable t) {
            sendJson(ex, 500, Map.of("ok", false, "error_code", "INTERNAL_ERROR", "message", String.valueOf(t.getMessage())));
        }
    }

    private void handleOAuthRegister(HttpExchange ex) throws IOException {
        try {
            if (!checkLoopbackHostAndOrigin(ex)) {
                return;
            }
            if (!"/oauth/register".equals(ex.getRequestURI().getPath())) {
                sendJson(ex, 404, Map.of("error", "not_found"));
                return;
            }
            if (!"POST".equalsIgnoreCase(ex.getRequestMethod())) {
                sendJson(ex, 405, Map.of("error", "method_not_allowed"));
                return;
            }

            JsonObject body;
            try {
                body = JsonParser.parseString(readBodyUtf8(ex)).getAsJsonObject();
            } catch (Exception e) {
                sendJson(ex, 400, Map.of("error", "invalid_client_metadata"));
                return;
            }

            if (!body.has("redirect_uris") || !body.get("redirect_uris").isJsonArray()) {
                sendJson(ex, 400, Map.of("error", "invalid_redirect_uri"));
                return;
            }
            JsonArray arr = body.getAsJsonArray("redirect_uris");
            if (arr.isEmpty()) {
                sendJson(ex, 400, Map.of("error", "invalid_redirect_uri"));
                return;
            }
            List<String> redirectUris = new ArrayList<>(arr.size());
            for (JsonElement el : arr) {
                if (!el.isJsonPrimitive() || !el.getAsJsonPrimitive().isString()) {
                    sendJson(ex, 400, Map.of("error", "invalid_redirect_uri"));
                    return;
                }
                String rawUri = el.getAsString();
                if (!isLoopbackRedirectUri(rawUri)) {
                    sendJson(ex, 400, Map.of("error", "invalid_redirect_uri"));
                    return;
                }
                redirectUris.add(rawUri);
            }

            String clientName = "MCP Client";
            if (body.has("client_name") && body.get("client_name").isJsonPrimitive()) {
                String rawName = body.get("client_name").getAsString().trim();
                if (!rawName.isEmpty()) {
                    clientName = rawName.length() > 128 ? rawName.substring(0, 128) : rawName;
                }
            }

            String clientId = UUID.randomUUID().toString();
            OAuthClient client = new OAuthClient(clientId, clientName, List.copyOf(redirectUris));
            synchronized (oauthClients) {
                oauthClients.put(clientId, client);
            }

            Map<String, Object> resp = new LinkedHashMap<>();
            resp.put("client_id", client.clientId());
            resp.put("client_name", client.clientName());
            resp.put("redirect_uris", client.redirectUris());
            resp.put("token_endpoint_auth_method", "none");
            sendJson(ex, 201, resp);
        } catch (Throwable t) {
            sendJson(ex, 500, Map.of("error", "server_error"));
        }
    }

    private void handleOAuthAuthorize(HttpExchange ex) throws IOException {
        try {
            if (!checkLoopbackHostAndOrigin(ex)) {
                return;
            }
            if (!"/oauth/authorize".equals(ex.getRequestURI().getPath())) {
                sendJson(ex, 404, Map.of("error", "not_found"));
                return;
            }
            String method = ex.getRequestMethod();
            if ("GET".equalsIgnoreCase(method)) {
                Map<String, String> q = parseFormParams(ex.getRequestURI().getRawQuery());
                String responseType = q.get("response_type");
                String clientId = q.get("client_id");
                String redirectUri = q.get("redirect_uri");
                String codeChallengeMethod = q.get("code_challenge_method");
                String codeChallenge = q.get("code_challenge");
                String state = q.get("state");

                OAuthClient client;
                synchronized (oauthClients) {
                    client = clientId == null ? null : oauthClients.get(clientId);
                }
                if (!"code".equals(responseType)
                    || client == null
                    || redirectUri == null
                    || !isLoopbackRedirectUri(redirectUri)
                    || !client.redirectUris().contains(redirectUri)
                    || !"S256".equals(codeChallengeMethod)
                    || codeChallenge == null
                    || codeChallenge.isBlank()) {
                    sendJson(ex, 400, Map.of("error", "invalid_request"));
                    return;
                }

                pruneExpiredOAuthEntries();
                if (pendingAuthRequests.size() >= MAX_PENDING_AUTH) {
                    pendingAuthRequests.clear();
                }
                String csrf = generateSecureToken();
                pendingAuthRequests.put(csrf, new PendingAuthRequest(
                    client.clientId(),
                    client.clientName(),
                    redirectUri,
                    codeChallenge,
                    state,
                    System.currentTimeMillis() + CSRF_TTL_MS
                ));

                String html = renderAuthorizeHtml(client.clientName(), redirectUri, csrf);
                byte[] bytes = html.getBytes(StandardCharsets.UTF_8);
                ex.getResponseHeaders().set("Content-Type", "text/html; charset=utf-8");
                ex.getResponseHeaders().set("Cache-Control", "no-store");
                ex.sendResponseHeaders(200, bytes.length);
                try (OutputStream os = ex.getResponseBody()) {
                    os.write(bytes);
                }
                ex.close();
                return;
            }

            if ("POST".equalsIgnoreCase(method)) {
                Map<String, String> form = parseFormParams(readBodyUtf8(ex));
                String csrf = form.get("csrf");
                String decision = form.get("decision");

                PendingAuthRequest req = csrf == null ? null : pendingAuthRequests.remove(csrf);
                if (req == null || System.currentTimeMillis() > req.expiresAtMs()) {
                    sendJson(ex, 403, Map.of("error", "invalid_csrf"));
                    return;
                }

                String location;
                if ("allow".equals(decision)) {
                    pruneExpiredOAuthEntries();
                    if (authCodes.size() >= MAX_AUTH_CODES) {
                        authCodes.clear();
                    }
                    String code = generateSecureToken();
                    authCodes.put(code, new AuthCodeEntry(
                        req.clientId(),
                        req.redirectUri(),
                        req.codeChallenge(),
                        System.currentTimeMillis() + AUTH_CODE_TTL_MS
                    ));
                    location = appendQueryParam(req.redirectUri(), "code", code);
                } else {
                    location = appendQueryParam(req.redirectUri(), "error", "access_denied");
                }
                if (req.state() != null && !req.state().isEmpty()) {
                    location = appendQueryParam(location, "state", req.state());
                }

                ex.getResponseHeaders().set("Location", location);
                ex.getResponseHeaders().set("Cache-Control", "no-store");
                ex.sendResponseHeaders(302, -1);
                ex.close();
                return;
            }

            sendJson(ex, 405, Map.of("error", "method_not_allowed"));
        } catch (Throwable t) {
            sendJson(ex, 500, Map.of("error", "server_error"));
        }
    }

    private void handleOAuthToken(HttpExchange ex) throws IOException {
        try {
            if (!checkLoopbackHostAndOrigin(ex)) {
                return;
            }
            if (!"/oauth/token".equals(ex.getRequestURI().getPath())) {
                sendJson(ex, 404, Map.of("error", "not_found"));
                return;
            }
            if (!"POST".equalsIgnoreCase(ex.getRequestMethod())) {
                sendJson(ex, 405, Map.of("error", "method_not_allowed"));
                return;
            }

            String rawBody = readBodyUtf8(ex);
            String contentType = ex.getRequestHeaders().getFirst("Content-Type");
            Map<String, String> params;
            if ((contentType != null && contentType.toLowerCase().contains("application/json"))
                || rawBody.trim().startsWith("{")) {
                params = parseJsonStringMap(rawBody);
            } else {
                params = parseFormParams(rawBody);
            }

            String grantType = params.get("grant_type");
            String code = params.get("code");
            String redirectUri = params.get("redirect_uri");
            String clientId = params.get("client_id");
            String codeVerifier = params.get("code_verifier");

            AuthCodeEntry entry = (code == null || code.isEmpty()) ? null : authCodes.remove(code);
            if (!"authorization_code".equals(grantType)
                || entry == null
                || System.currentTimeMillis() > entry.expiresAtMs()
                || !entry.clientId().equals(clientId)
                || !entry.redirectUri().equals(redirectUri)
                || codeVerifier == null
                || codeVerifier.isEmpty()
                || !verifyPkceS256(codeVerifier, entry.codeChallenge())) {
                sendJson(ex, 400, Map.of("error", "invalid_grant"));
                return;
            }

            ex.getResponseHeaders().set("Cache-Control", "no-store");
            Map<String, Object> tokenResp = new LinkedHashMap<>();
            tokenResp.put("access_token", token);
            tokenResp.put("token_type", "Bearer");
            sendJson(ex, 200, tokenResp);
        } catch (Throwable t) {
            sendJson(ex, 400, Map.of("error", "invalid_grant"));
        }
    }

    private void handleInitialize(HttpExchange ex, JsonElement idEl) throws IOException {
        String sessionId = UUID.randomUUID().toString();
        activeSessions.add(sessionId);
        synchronized (this) {
            if (writableControllerSessionId == null) {
                writableControllerSessionId = sessionId;
            }
        }
        ex.getResponseHeaders().set("MCP-Session-Id", sessionId);

        Map<String, Object> result = new LinkedHashMap<>();
        result.put("protocolVersion", MCP_PROTOCOL_VERSION);
        result.put("capabilities", Map.of("tools", Map.of("listChanged", false)));
        result.put("serverInfo", Map.of("name", "geminiovo-forge", "version", modVersion));
        sendJson(ex, 200, jsonRpcResult(idEl, result));
    }

    private void handleToolCall(HttpExchange ex, JsonElement idEl, JsonObject params) throws IOException {
        String toolName = params.has("name") && !params.get("name").isJsonNull()
            ? params.get("name").getAsString() : "";
        JsonObject args = params.has("arguments") && params.get("arguments").isJsonObject()
            ? params.getAsJsonObject("arguments") : new JsonObject();

        String sessionId = ex.getRequestHeaders().getFirst("MCP-Session-Id");
        boolean writable = isWritableToolCall(toolName, args);

        if (writable) {
            boolean allowed;
            synchronized (this) {
                if (writableControllerSessionId == null && sessionId != null && activeSessions.contains(sessionId)) {
                    writableControllerSessionId = sessionId;
                }
                allowed = (writableControllerSessionId == null && sessionId == null)
                    || (sessionId != null && sessionId.equals(writableControllerSessionId));
            }
            if (!allowed) {
                Map<String, Object> conflictPayload = new LinkedHashMap<>();
                conflictPayload.put("ok", false);
                conflictPayload.put("error_code", "CONTROLLER_CONFLICT");
                conflictPayload.put("message", "Another active MCP session currently holds writable controller ownership");
                sendJson(ex, 409, jsonRpcToolResult(idEl, conflictPayload, true));
                return;
            }
        }

        boolean acquiredPollPermit = false;
        if ("get_events".equals(toolName) && isBlockingGetEvents(args)) {
            acquiredPollPermit = blockingPollPermits.tryAcquire();
            if (!acquiredPollPermit) {
                Map<String, Object> busy = toolDispatcher.onLongPollBusy(args);
                sendJson(ex, 200, jsonRpcToolResult(idEl, busy, false));
                return;
            }
        }
        try {
            Map<String, Object> payload = toolDispatcher.callTool(toolName, args);
            boolean isErr = Boolean.FALSE.equals(payload.get("ok"));
            sendJson(ex, 200, jsonRpcToolResult(idEl, payload, isErr));
        } finally {
            if (acquiredPollPermit) {
                blockingPollPermits.release();
            }
        }
    }

    private static boolean isBlockingGetEvents(JsonObject args) {
        if (args == null || !args.has("wait_s") || args.get("wait_s").isJsonNull()) {
            return false;
        }
        try {
            double waitS = args.get("wait_s").getAsDouble();
            return Double.isFinite(waitS) && waitS > 0.0;
        } catch (Exception ignored) {
            return false;
        }
    }

    private void handleHarness(HttpExchange ex) throws IOException {
        try {
            if (!harnessEnabled || harnessDispatcher == null) {
                sendJson(ex, 404, Map.of("ok", false, "error_code", "NOT_FOUND", "message", "Acceptance harness disabled"));
                return;
            }
            if (!checkSecurityHeaders(ex)) {
                return;
            }
            if (!"POST".equalsIgnoreCase(ex.getRequestMethod())) {
                sendJson(ex, 405, Map.of("ok", false, "error_code", "METHOD_NOT_ALLOWED"));
                return;
            }
            String bodyStr = readBodyUtf8(ex);
            JsonObject req = JsonParser.parseString(bodyStr).getAsJsonObject();
            String action = req.has("action") ? req.get("action").getAsString() : "";
            JsonObject params = req.has("params") && req.get("params").isJsonObject()
                ? req.getAsJsonObject("params") : new JsonObject();

            Map<String, Object> resp = harnessDispatcher.handleScenario(action, params);
            sendJson(ex, 200, resp);
        } catch (Throwable t) {
            sendJson(ex, 500, Map.of("ok", false, "error_code", "HARNESS_ERROR", "message", String.valueOf(t.getMessage())));
        }
    }

    private boolean isWritableToolCall(String toolName, JsonObject args) {
        if (READ_ONLY_TOOLS.contains(toolName)) {
            return false;
        }
        if ("protection".equals(toolName)) {
            String action = args.has("action") && !args.get("action").isJsonNull()
                ? args.get("action").getAsString() : "";
            return !"list".equalsIgnoreCase(action);
        }
        return true;
    }

    private boolean checkSecurityHeaders(HttpExchange ex) throws IOException {
        if (!checkLoopbackHostAndOrigin(ex)) {
            return false;
        }
        return checkBearerAuth(ex, false);
    }

    private boolean checkLoopbackHostAndOrigin(HttpExchange ex) throws IOException {
        // 1. Validate Host header strictly loopback
        String hostHeader = ex.getRequestHeaders().getFirst("Host");
        if (!isLoopbackHostHeader(hostHeader)) {
            sendJson(ex, 403, Map.of("ok", false, "error_code", "FORBIDDEN_HOST", "message", "Non-loopback Host rejected"));
            return false;
        }

        // 2. Validate Origin header if present (missing Origin allowed; non-loopback rejected with 403)
        String originHeader = ex.getRequestHeaders().getFirst("Origin");
        if (originHeader != null && !originHeader.isBlank() && !isLoopbackOrigin(originHeader)) {
            sendJson(ex, 403, Map.of("ok", false, "error_code", "FORBIDDEN_ORIGIN", "message", "Non-loopback Origin rejected"));
            return false;
        }
        return true;
    }

    private boolean checkBearerAuth(HttpExchange ex, boolean includeOAuthMetadataHeader) throws IOException {
        String authHeader = ex.getRequestHeaders().getFirst("Authorization");
        if (authHeader == null || !authHeader.startsWith("Bearer ")) {
            if (includeOAuthMetadataHeader) {
                setWwwAuthenticateHeader(ex);
            }
            sendJson(ex, 401, Map.of("ok", false, "error_code", "UNAUTHORIZED", "message", "Missing Bearer token"));
            return false;
        }
        String supplied = authHeader.substring("Bearer ".length()).trim();
        if (!isTokenMatch(supplied)) {
            if (includeOAuthMetadataHeader) {
                setWwwAuthenticateHeader(ex);
            }
            sendJson(ex, 401, Map.of("ok", false, "error_code", "UNAUTHORIZED", "message", "Invalid Bearer token"));
            return false;
        }
        return true;
    }

    private void setWwwAuthenticateHeader(HttpExchange ex) {
        ex.getResponseHeaders().set(
            "WWW-Authenticate",
            "Bearer resource_metadata=\"http://127.0.0.1:" + boundPort + "/.well-known/oauth-protected-resource\""
        );
    }

    private boolean isTokenMatch(String supplied) {
        if (supplied == null) return false;
        String current = this.token;
        return MessageDigest.isEqual(
            supplied.getBytes(StandardCharsets.UTF_8),
            current.getBytes(StandardCharsets.UTF_8)
        );
    }

    private void pruneExpiredOAuthEntries() {
        long now = System.currentTimeMillis();
        pendingAuthRequests.entrySet().removeIf(e -> now > e.getValue().expiresAtMs());
        authCodes.entrySet().removeIf(e -> now > e.getValue().expiresAtMs());
    }

    private static boolean isLoopbackRedirectUri(String rawUri) {
        if (rawUri == null || rawUri.isBlank()) return false;
        try {
            URI uri = URI.create(rawUri.trim());
            if (!"http".equalsIgnoreCase(uri.getScheme())) return false;
            if (uri.getFragment() != null) return false;
            String host = uri.getHost();
            if (host == null) return false;
            String low = host.toLowerCase();
            return "127.0.0.1".equals(low) || "localhost".equals(low) || "::1".equals(low) || "[::1]".equals(low);
        } catch (Exception e) {
            return false;
        }
    }

    private static boolean verifyPkceS256(String codeVerifier, String codeChallenge) {
        try {
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            byte[] digest = md.digest(codeVerifier.getBytes(StandardCharsets.US_ASCII));
            String computed = Base64.getUrlEncoder().withoutPadding().encodeToString(digest);
            return MessageDigest.isEqual(
                computed.getBytes(StandardCharsets.UTF_8),
                codeChallenge.getBytes(StandardCharsets.UTF_8)
            );
        } catch (NoSuchAlgorithmException e) {
            throw new IllegalStateException("SHA-256 unavailable", e);
        }
    }

    private static Map<String, String> parseFormParams(String raw) {
        Map<String, String> map = new LinkedHashMap<>();
        if (raw == null || raw.isEmpty()) return map;
        for (String pair : raw.split("&")) {
            if (pair.isEmpty()) continue;
            int eq = pair.indexOf('=');
            String k = eq >= 0 ? pair.substring(0, eq) : pair;
            String v = eq >= 0 ? pair.substring(eq + 1) : "";
            map.put(
                URLDecoder.decode(k, StandardCharsets.UTF_8),
                URLDecoder.decode(v, StandardCharsets.UTF_8)
            );
        }
        return map;
    }

    private static Map<String, String> parseJsonStringMap(String raw) {
        Map<String, String> map = new LinkedHashMap<>();
        JsonObject obj = JsonParser.parseString(raw).getAsJsonObject();
        for (Map.Entry<String, JsonElement> e : obj.entrySet()) {
            if (e.getValue() != null && e.getValue().isJsonPrimitive()) {
                map.put(e.getKey(), e.getValue().getAsString());
            }
        }
        return map;
    }

    private static String appendQueryParam(String baseUri, String key, String value) {
        String sep = baseUri.contains("?") ? "&" : "?";
        return baseUri + sep
            + URLEncoder.encode(key, StandardCharsets.UTF_8)
            + "="
            + URLEncoder.encode(value, StandardCharsets.UTF_8);
    }

    private static String renderAuthorizeHtml(String clientName, String redirectUri, String csrf) {
        String safeClient = escapeHtml(clientName);
        String safeRedirect = escapeHtml(redirectUri);
        String safeCsrf = escapeHtml(csrf);
        return "<!DOCTYPE html>\n"
            + "<html lang=\"zh-CN\"><head><meta charset=\"utf-8\">"
            + "<title>GeminiOVO 授权连接 / Authorize MCP Client</title>"
            + "<style>body{font-family:system-ui,-apple-system,sans-serif;background:#111827;color:#f3f4f6;"
            + "display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0}"
            + ".card{background:#1f2937;border:1px solid #374151;border-radius:12px;padding:24px;max-width:440px;width:90%}"
            + "h1{font-size:18px;margin:0 0 12px}p{font-size:14px;color:#d1d5db;line-height:1.5}"
            + ".meta{background:#111827;border-radius:8px;padding:10px 12px;font-size:12px;word-break:break-all;margin:14px 0}"
            + ".actions{display:flex;gap:12px;margin-top:18px}"
            + "button{flex:1;padding:10px 14px;border-radius:8px;border:0;font-size:14px;font-weight:600;cursor:pointer}"
            + ".allow{background:#10b981;color:#052e16}.deny{background:#374151;color:#f3f4f6}</style></head>"
            + "<body><div class=\"card\">"
            + "<h1>GeminiOVO 本机 MCP 连接授权</h1>"
            + "<p>客户端 <strong>" + safeClient + "</strong> 请求连接当前 Minecraft 世界中的 GeminiOVO 伙伴。</p>"
            + "<div class=\"meta\">回调地址：" + safeRedirect + "</div>"
            + "<form method=\"post\" action=\"/oauth/authorize\">"
            + "<input type=\"hidden\" name=\"csrf\" value=\"" + safeCsrf + "\">"
            + "<div class=\"actions\">"
            + "<button class=\"allow\" type=\"submit\" name=\"decision\" value=\"allow\">允许连接 / Allow</button>"
            + "<button class=\"deny\" type=\"submit\" name=\"decision\" value=\"deny\">拒绝 / Deny</button>"
            + "</div></form></div></body></html>";
    }

    private static String escapeHtml(String s) {
        if (s == null) return "";
        StringBuilder out = new StringBuilder(s.length());
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            switch (c) {
                case '&' -> out.append("&amp;");
                case '<' -> out.append("&lt;");
                case '>' -> out.append("&gt;");
                case '"' -> out.append("&quot;");
                case '\'' -> out.append("&#39;");
                default -> out.append(c);
            }
        }
        return out.toString();
    }

    private static String loadOrCreateToken(HomePaths homePaths) {
        if (homePaths == null) {
            return generateSecureToken();
        }
        Path file = homePaths.tokenFile();
        try {
            if (Files.exists(file)) {
                String existing = Files.readString(file, StandardCharsets.UTF_8).trim();
                if (isValidPersistedToken(existing)) {
                    return existing;
                }
            }
            String generated = generateSecureToken();
            saveTokenAtomic(homePaths, generated);
            return generated;
        } catch (IOException e) {
            throw new UncheckedIOException("Failed to load or persist MCP token at " + file, e);
        }
    }

    private static boolean isValidPersistedToken(String raw) {
        if (raw == null || raw.length() < 32) return false;
        for (int i = 0; i < raw.length(); i++) {
            char c = raw.charAt(i);
            boolean ok = (c >= '0' && c <= '9')
                || (c >= 'a' && c <= 'z')
                || (c >= 'A' && c <= 'Z');
            if (!ok) return false;
        }
        return true;
    }

    private static void saveTokenAtomic(HomePaths homePaths, String tokenValue) throws IOException {
        homePaths.ensureExists();
        Path target = homePaths.tokenFile();
        Path tmp = target.resolveSibling("mcp-token.tmp");
        Files.writeString(tmp, tokenValue + "\n", StandardCharsets.UTF_8);
        try {
            Files.move(tmp, target, StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE);
        } catch (IOException e) {
            Files.move(tmp, target, StandardCopyOption.REPLACE_EXISTING);
        }
    }

    public static boolean isLoopbackHostHeader(String hostHeader) {
        if (hostHeader == null || hostHeader.isBlank()) return false;
        String h = hostHeader.trim().toLowerCase();
        if (h.startsWith("[::1]")) {
            return h.equals("[::1]") || h.startsWith("[::1]:");
        }
        int colon = h.indexOf(':');
        String hostOnly = colon >= 0 ? h.substring(0, colon) : h;
        return "127.0.0.1".equals(hostOnly) || "localhost".equals(hostOnly);
    }

    public static boolean isLoopbackOrigin(String originHeader) {
        try {
            URI uri = URI.create(originHeader.trim());
            String host = uri.getHost();
            if (host == null) return false;
            String low = host.toLowerCase();
            return "127.0.0.1".equals(low) || "localhost".equals(low) || "::1".equals(low) || "[::1]".equals(low);
        } catch (Exception e) {
            return false;
        }
    }

    private static Map<String, Object> jsonRpcResult(JsonElement idEl, Map<String, Object> result) {
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("jsonrpc", "2.0");
        out.put("id", toIdValue(idEl));
        out.put("result", result);
        return out;
    }

    private static Map<String, Object> jsonRpcToolResult(JsonElement idEl, Map<String, Object> payload, boolean isError) {
        Map<String, Object> result = new LinkedHashMap<>();
        result.put("structuredContent", payload);
        result.put("content", List.of(Map.of("type", "text", "text", GSON.toJson(payload))));
        result.put("isError", isError);
        return jsonRpcResult(idEl, result);
    }

    private static Map<String, Object> jsonRpcError(JsonElement idEl, int code, String message, String errorCode) {
        Map<String, Object> err = new LinkedHashMap<>();
        err.put("code", code);
        err.put("message", message);
        err.put("data", Map.of("error_code", errorCode));
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("jsonrpc", "2.0");
        out.put("id", toIdValue(idEl));
        out.put("error", err);
        return out;
    }

    private static Object toIdValue(JsonElement idEl) {
        if (idEl == null || idEl.isJsonNull()) return null;
        if (idEl.isJsonPrimitive()) {
            var p = idEl.getAsJsonPrimitive();
            if (p.isNumber()) return p.getAsLong();
            if (p.isString()) return p.getAsString();
        }
        return idEl.toString();
    }

    private static String readBodyUtf8(HttpExchange ex) throws IOException {
        try (InputStream is = ex.getRequestBody()) {
            return new String(is.readAllBytes(), StandardCharsets.UTF_8);
        }
    }

    private static void sendJson(HttpExchange ex, int status, Object payload) throws IOException {
        byte[] bytes = GSON.toJson(payload).getBytes(StandardCharsets.UTF_8);
        ex.getResponseHeaders().set("Content-Type", "application/json; charset=utf-8");
        ex.sendResponseHeaders(status, bytes.length);
        try (OutputStream os = ex.getResponseBody()) {
            os.write(bytes);
        }
        ex.close();
    }

    private static String generateSecureToken() {
        byte[] bytes = new byte[32];
        new SecureRandom().nextBytes(bytes);
        StringBuilder sb = new StringBuilder(bytes.length * 2);
        for (byte b : bytes) {
            sb.append(String.format("%02x", b));
        }
        return sb.toString();
    }
}
