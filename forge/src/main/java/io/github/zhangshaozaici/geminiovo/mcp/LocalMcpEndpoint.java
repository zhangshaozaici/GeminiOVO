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
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicLong;

/**
 * In-process local MCP Streamable HTTP (2025-11-25) endpoint.
 *
 * Security invariants:
 * - Strictly binds to 127.0.0.1 loopback only.
 * - Rejects non-loopback Host headers (403) and non-loopback Origin headers (403).
 * - Requires Authorization: Bearer <token> on /mcp, or valid capability path /mcp/<token> (401).
 * - Enforces single writable controller session via MCP-Session-Id (409 CONTROLLER_CONFLICT).
 * - Never touches live Minecraft objects on HTTP worker threads; delegates to ToolDispatcher.
 */
public final class LocalMcpEndpoint {
    public static final String MCP_PROTOCOL_VERSION = "2025-11-25";
    public static final int DEFAULT_MCP_PORT = 38472;
    public static final String PLAY_GUIDANCE = "陪玩时主动观察并决定下一件有用的事，直接执行，无需逐步请示。主人新消息优先，喊停立即 stop，等新意图，不重做旧任务。"
        + "先接续未完目标，空闲用 get_events(wait_mode=initiative,after=已读游标,wait_s=45,compact=true)，按 idle_scene 和现场选择目标。"
        + "自主提交带 scene_id，过期先看新消息。遵守保护和预算，不擅拆已有设施。";

    private static final Gson GSON = new GsonBuilder().serializeNulls().create();

    private static final Set<String> READ_ONLY_TOOLS = Set.of(
        "companion_status",
        "observe",
        "plan_query",
        "get_events"
    );

    public static final Set<String> OBSERVER_CLIENT_NAMES = Set.of(
        "geminiovo-telemetry-recorder"
    );

    public static boolean isObserverClientName(String clientName) {
        if (clientName == null || clientName.isBlank()) {
            return false;
        }
        return OBSERVER_CLIENT_NAMES.contains(clientName.trim().toLowerCase(Locale.ROOT));
    }

    public interface ToolDispatcher {
        List<Map<String, Object>> listToolDefinitions();
        Map<String, Object> callTool(String toolName, JsonObject args);
        default Map<String, Object> callTool(String toolName, JsonObject args, boolean observerSession) {
            return callTool(toolName, args);
        }
    }

    private final ToolDispatcher toolDispatcher;
    private final String modVersion;
    private final HomePaths homePaths;
    private final String instanceId;
    private volatile String token;

    private HttpServer httpServer;
    private ExecutorService executor;
    private int boundPort = -1;

    private final Set<String> activeSessions = ConcurrentHashMap.newKeySet();
    private final Set<String> observerSessions = ConcurrentHashMap.newKeySet();
    private final AtomicLong observerToolCalls = new AtomicLong(0);
    private final AtomicLong controllerToolCalls = new AtomicLong(0);
    private volatile String writableControllerSessionId = null;

    public LocalMcpEndpoint(
        ToolDispatcher toolDispatcher,
        String modVersion
    ) {
        this(toolDispatcher, modVersion, null);
    }

    public LocalMcpEndpoint(
        ToolDispatcher toolDispatcher,
        String modVersion,
        HomePaths homePaths
    ) {
        this.toolDispatcher = toolDispatcher;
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
        observerSessions.clear();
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

        executor = Executors.newFixedThreadPool(16, r -> {
            Thread t = new Thread(r, "geminiovo-mcp-http");
            t.setDaemon(true);
            return t;
        });
        httpServer.setExecutor(executor);

        httpServer.createContext("/mcp", this::handleMcp);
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
        observerSessions.clear();
        writableControllerSessionId = null;
    }

    public boolean isObserverSession(String sessionId) {
        return sessionId != null && observerSessions.contains(sessionId);
    }

    public long getObserverToolCalls() {
        return observerToolCalls.get();
    }

    public long getControllerToolCalls() {
        return controllerToolCalls.get();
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

    public String getToken() {
        return token;
    }

    public String getInstanceId() {
        return instanceId;
    }

    private void handleMcp(HttpExchange ex) throws IOException {
        try {
            if (!checkLoopbackHostAndOrigin(ex)) {
                return;
            }
            String path = ex.getRequestURI().getPath();
            if ("/mcp".equals(path)) {
                if (!checkBearerAuth(ex)) {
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
                    observerSessions.remove(sid);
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
                sendJson(ex, 405, Map.of(
                    "ok", false,
                    "error_code", "METHOD_NOT_ALLOWED",
                    "message", "Streamable HTTP MCP requires POST JSON-RPC (initialize -> MCP-Session-Id -> tools/call); do not open as a web page"
                ));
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
                case "initialize" -> handleInitialize(ex, idEl, params);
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

    private void handleInitialize(HttpExchange ex, JsonElement idEl, JsonObject params) throws IOException {
        String sessionId = UUID.randomUUID().toString();
        activeSessions.add(sessionId);
        if (params != null && params.has("clientInfo") && params.get("clientInfo").isJsonObject()) {
            JsonObject clientInfo = params.getAsJsonObject("clientInfo");
            String clientName = clientInfo.has("name") && !clientInfo.get("name").isJsonNull()
                ? clientInfo.get("name").getAsString() : null;
            if (isObserverClientName(clientName)) {
                observerSessions.add(sessionId);
            }
        }
        ex.getResponseHeaders().set("MCP-Session-Id", sessionId);

        Map<String, Object> result = new LinkedHashMap<>();
        result.put("protocolVersion", MCP_PROTOCOL_VERSION);
        result.put("capabilities", Map.of("tools", Map.of("listChanged", false)));
        result.put("serverInfo", Map.of("name", "geminiovo-forge", "version", modVersion));
        result.put("instructions", "Join with companion_join, then companion_status. " + PLAY_GUIDANCE
            + " plan_submit(request_id,budget,wait_s=30,after,compact=true,watch_items) 一次交目标 objective 或连续 steps。"
            + "用 branch/loop 就地判断，空手右键用 empty_hand=true。读 events、brief_state.job.delivery 和 inventory_counts。"
            + "有同任务有效摘要就直接决策。等待加 want_delta=true 后从 brief_state.job 取任务号，续等 attention 用该任务号和 base_id=brief_state.snapshot_id。未知效果勿重发。observe 可带 after，只查缺项。");
        sendJson(ex, 200, jsonRpcResult(idEl, result));
    }

    private void handleToolCall(HttpExchange ex, JsonElement idEl, JsonObject params) throws IOException {
        String toolName = params.has("name") && !params.get("name").isJsonNull()
            ? params.get("name").getAsString() : "";
        JsonObject args = params.has("arguments") && params.get("arguments").isJsonObject()
            ? params.getAsJsonObject("arguments") : new JsonObject();

        String sessionId = ex.getRequestHeaders().getFirst("MCP-Session-Id");
        boolean observerSession = sessionId != null && observerSessions.contains(sessionId);
        boolean writable = !"stop".equals(toolName) && isWritableToolCall(toolName, args);
        if (sessionId != null && !activeSessions.contains(sessionId) && !"stop".equals(toolName)) {
            sendJson(ex, 404, jsonRpcError(idEl, -32001, "Session expired, initialize again", "SESSION_EXPIRED"));
            return;
        }
        if (observerSession && ("stop".equals(toolName) || writable)) {
            Map<String, Object> forbidden = new LinkedHashMap<>();
            forbidden.put("ok", false);
            forbidden.put("error_code", "OBSERVER_READ_ONLY");
            forbidden.put("message", "Read-only observer session cannot invoke mutating or stop tools");
            sendJson(ex, 403, jsonRpcToolResult(idEl, forbidden, true));
            return;
        }

        if (writable) {
            if (sessionId == null) {
                sendJson(ex, 400, jsonRpcError(idEl, -32001, "Initialize before writing", "SESSION_REQUIRED"));
                return;
            }
            boolean allowed;
            synchronized (this) {
                if (writableControllerSessionId == null && sessionId != null && activeSessions.contains(sessionId)) {
                    writableControllerSessionId = sessionId;
                }
                allowed = sessionId != null && activeSessions.contains(sessionId) && sessionId.equals(writableControllerSessionId);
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

        if (observerSession) {
            observerToolCalls.incrementAndGet();
        } else {
            controllerToolCalls.incrementAndGet();
        }
        Map<String, Object> payload = toolDispatcher.callTool(toolName, args, observerSession);
        boolean isErr = Boolean.FALSE.equals(payload.get("ok"));
        boolean compact = args.has("compact") && args.get("compact").isJsonPrimitive()
            && args.getAsJsonPrimitive("compact").isBoolean() && args.get("compact").getAsBoolean();
        sendJson(ex, 200, jsonRpcToolResult(idEl, payload, isErr, compact));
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

    private boolean checkBearerAuth(HttpExchange ex) throws IOException {
        String authHeader = ex.getRequestHeaders().getFirst("Authorization");
        if (authHeader == null || !authHeader.startsWith("Bearer ")) {
            sendJson(ex, 401, Map.of("ok", false, "error_code", "UNAUTHORIZED", "message", "Missing Bearer token"));
            return false;
        }
        String supplied = authHeader.substring("Bearer ".length()).trim();
        if (!isTokenMatch(supplied)) {
            sendJson(ex, 401, Map.of("ok", false, "error_code", "UNAUTHORIZED", "message", "Invalid Bearer token"));
            return false;
        }
        return true;
    }

    private boolean isTokenMatch(String supplied) {
        if (supplied == null) return false;
        String current = this.token;
        return MessageDigest.isEqual(
            supplied.getBytes(StandardCharsets.UTF_8),
            current.getBytes(StandardCharsets.UTF_8)
        );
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
        return jsonRpcToolResult(idEl, payload, isError, false);
    }

    private static Map<String, Object> jsonRpcToolResult(
        JsonElement idEl, Map<String, Object> payload, boolean isError, boolean compact
    ) {
        Map<String, Object> result = new LinkedHashMap<>();
        if (!compact) result.put("structuredContent", payload);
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
