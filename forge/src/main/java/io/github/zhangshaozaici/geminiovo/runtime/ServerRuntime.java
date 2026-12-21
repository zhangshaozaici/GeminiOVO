package io.github.zhangshaozaici.geminiovo.runtime;

import com.google.gson.Gson;
import com.google.gson.GsonBuilder;
import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import io.github.zhangshaozaici.geminiovo.action.ActionExecutor;
import io.github.zhangshaozaici.geminiovo.action.ActionRegistry;
import io.github.zhangshaozaici.geminiovo.companion.CompanionLifecycle;
import io.github.zhangshaozaici.geminiovo.companion.CompanionPlayer;
import io.github.zhangshaozaici.geminiovo.companion.CompanionSkinCodec;
import io.github.zhangshaozaici.geminiovo.control.ActionControl;
import io.github.zhangshaozaici.geminiovo.control.SelfRescueController;
import io.github.zhangshaozaici.geminiovo.evidence.OperationJournal;
import io.github.zhangshaozaici.geminiovo.evidence.PacketEvidenceBus;
import io.github.zhangshaozaici.geminiovo.mcp.EventCursor;
import io.github.zhangshaozaici.geminiovo.mcp.LocalMcpEndpoint;
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto;
import io.github.zhangshaozaici.geminiovo.model.ItemView;
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.DecisionTraceView;
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.GameMetricsView;
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.JobReceiptView;
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.OperationReceiptView;
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PlanBudgetDto;
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PlanStepDto;
import io.github.zhangshaozaici.geminiovo.navigation.PathFollower;
import io.github.zhangshaozaici.geminiovo.network.GeminiNetwork;
import io.github.zhangshaozaici.geminiovo.perception.EnvironmentMemory;
import io.github.zhangshaozaici.geminiovo.perception.ObservationStore;
import io.github.zhangshaozaici.geminiovo.perception.WorldObservation;
import io.github.zhangshaozaici.geminiovo.protection.AccessPolicy;
import io.github.zhangshaozaici.geminiovo.protection.OwnerRegistry;
import io.github.zhangshaozaici.geminiovo.storage.CompanionStore;
import io.github.zhangshaozaici.geminiovo.storage.HomePaths;
import net.minecraft.ChatFormatting;
import net.minecraft.core.registries.Registries;
import net.minecraft.network.chat.ClickEvent;
import net.minecraft.resources.ResourceKey;
import net.minecraft.resources.ResourceLocation;
import net.minecraft.network.chat.Component;
import net.minecraft.network.chat.HoverEvent;
import net.minecraft.network.chat.MutableComponent;
import net.minecraft.network.chat.Style;
import net.minecraft.server.MinecraftServer;
import net.minecraft.server.level.ServerLevel;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.world.damagesource.DamageSource;
import net.minecraft.world.entity.item.ItemEntity;
import net.minecraft.world.entity.monster.Enemy;
import net.minecraft.world.item.ItemStack;
import net.minecraftforge.fml.ModList;
import net.minecraftforge.versions.forge.ForgeVersion;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

import javax.annotation.Nullable;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.Callable;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;
import java.util.function.BiConsumer;
import java.util.function.Consumer;
import java.util.regex.Pattern;

/**
 * Per-server authoritative runtime coordinator for GeminiOVO.
 * Owns module wiring, deterministic single-phase server tick advancement,
 * tick latency metrics, incoming chat & pickup hooks, and MCP endpoint lifecycle.
 */
public final class ServerRuntime implements LocalMcpEndpoint.ToolDispatcher, CompanionPlayer.LifecycleHooks {
    private static final Logger LOGGER = LoggerFactory.getLogger("GeminiOVO");
    private static final Gson PRETTY_GSON = new GsonBuilder().setPrettyPrinting().serializeNulls().create();

    public static final String MOD_VERSION = "0.1.0";
    public static final String KOTLIN_VERSION = "1.9.25";

    private static final Pattern STOP_WORD_PATTERN = Pattern.compile("\\b(stop|halt)\\b", Pattern.CASE_INSENSITIVE);
    private static final List<String> NEGATED_STOP_PHRASES = List.of(
        "别停", "不停", "不要停", "不用停", "先别停", "别住手", "don't stop", "dont stop", "do not stop", "never stop"
    );
    private static final Set<String> RESUME_PHRASES = Set.of(
        "继续", "恢复", "继续吧", "resume", "continue"
    );

    public static boolean isOwnerStopPhrase(@Nullable String text) {
        if (text == null) return false;
        String t = text.trim().toLowerCase(Locale.ROOT);
        if (t.isEmpty()) return false;
        for (String neg : NEGATED_STOP_PHRASES) {
            if (t.contains(neg)) {
                return false;
            }
        }
        return t.startsWith("停")
            || t.contains("停下")
            || t.contains("停一下")
            || t.contains("停一停")
            || t.contains("住手")
            || t.contains("别动")
            || STOP_WORD_PATTERN.matcher(t).find();
    }

    public static boolean isOwnerResumePhrase(@Nullable String text) {
        if (text == null) return false;
        return RESUME_PHRASES.contains(text.trim().toLowerCase(Locale.ROOT));
    }

    public static boolean shouldKeepStoppedOnStartup(
        boolean persistedStopped,
        @Nullable List<CompanionStore.UnresolvedOpRecord> unresolvedOps
    ) {
        return persistedStopped && unresolvedOps != null && !unresolvedOps.isEmpty();
    }

    public static boolean shouldFlushSynchronously(
        boolean prevStopped,
        long prevStopGen,
        Set<String> prevUnresolvedOpIds,
        boolean curStopped,
        long curStopGen,
        Set<String> curUnresolvedOpIds
    ) {
        if (prevStopped != curStopped || prevStopGen != curStopGen) {
            return true;
        }
        for (String id : curUnresolvedOpIds) {
            if (!prevUnresolvedOpIds.contains(id)) {
                return true;
            }
        }
        return false;
    }

    private final MinecraftServer server;
    private final HomePaths homePaths;
    private final CompanionStore companionStore;
    private final OwnerRegistry ownerRegistry;
    private final AccessPolicy accessPolicy;
    private final PacketEvidenceBus evidenceBus;
    private final OperationJournal operationJournal;
    private final ObservationStore observationStore;
    private final EnvironmentMemory environmentMemory;
    private final SelfRescueController selfRescueController;
    private final WorldObservation worldObservation;
    private final CompanionLifecycle companionLifecycle;
    private final ActionExecutor actionExecutor;
    private final ActionControl actionControl;
    private final EventCursor eventCursor;
    private final ReceiptVersionTracker receiptVersionTracker = new ReceiptVersionTracker();
    private final LocalMcpEndpoint mcpEndpoint;
    public enum TickIntentOwner {
        STOP,
        SELF_RESCUE,
        PLAN,
        IDLE
    }

    private SelfRescueController.RescueKind lastRescueKind = SelfRescueController.RescueKind.NONE;
    private volatile TickIntentOwner lastTickIntentOwner = TickIntentOwner.IDLE;
    private final AtomicLong physicsAdvanceCount = new AtomicLong(0);

    private final String worldId;
    private final String worldName;
    private final String startedAt;

    private record PendingPickupTouch(
        String opId,
        ServerPlayer picker,
        ItemEntity itemEntity,
        String itemId,
        int preEntityCount,
        int prePickerInvCount
    ) {}

    private final List<PendingPickupTouch> pendingPickupTouches = new ArrayList<>();
    private volatile long serverTickCount = 0L;
    private long tickStartNs = 0L;
    private final double[] tickSamplesMs = new double[200];
    private int tickSampleIndex = 0;
    private int tickSampleCount = 0;
    private double maxMainThreadStallMs = 0.0;
    private final AtomicLong totalMcpRoundtrips = new AtomicLong(0);
    private final AtomicLong totalModelWakeups = new AtomicLong(0);
    private volatile boolean running = false;
    private volatile boolean stateLoaded = false;
    private volatile Map<String, Object> cachedStatusSnapshot = Map.of();
    private volatile Map<String, Object> cachedMetricsSnapshot = Map.of();
    private boolean lastPersistedStopped = false;
    private long lastPersistedStopGen = 0L;
    private Set<String> lastPersistedUnresolvedOpIds = Set.of();

    private final PathFollower idleDropPathFollower = new PathFollower();
    @Nullable private UUID idleDropTargetUuid = null;
    private long idleDropTargetStartTick = -1L;
    private final Map<UUID, Long> idleDropCooldownUntilTick = new HashMap<>();

    private final AtomicInteger skinRevision = new AtomicInteger(1);
    @Nullable private volatile CompanionSkinCodec.SkinPayload currentSkin;

    @Nullable private volatile BiConsumer<CompanionPlayer, ServerPlayer> idleLookListener = null;
    @Nullable private volatile Consumer<ActionExecutor.SpeakEvent> speakListener = null;
    @Nullable private volatile Runnable stopSpeechCallback = null;

    public ServerRuntime(MinecraftServer server) {
        this.server = server;
        this.homePaths = HomePaths.resolve();
        this.companionStore = CompanionStore.getOrCreate(server.overworld());
        this.worldId = companionStore.getWorldId();
        this.worldName = server.getWorldData().getLevelName();
        this.startedAt = Instant.now().toString();

        this.ownerRegistry = new OwnerRegistry(homePaths);
        this.accessPolicy = new AccessPolicy();
        this.companionStore.applyProtectionsTo(accessPolicy);

        this.evidenceBus = new PacketEvidenceBus();
        this.operationJournal = new OperationJournal();
        this.operationJournal.restoreUnresolvedRecords(this.companionStore.listUnresolvedOps());
        this.evidenceBus.addListener(operationJournal);

        this.observationStore = new ObservationStore();
        this.environmentMemory = new EnvironmentMemory(this.accessPolicy);
        this.environmentMemory.restoreRecords(this.companionStore.listEnvironmentMemories());
        this.selfRescueController = new SelfRescueController();
        this.idleDropPathFollower.setAccessPolicy(this.accessPolicy);
        this.worldObservation = new WorldObservation(accessPolicy, ownerRegistry, observationStore, environmentMemory);
        this.companionLifecycle = new CompanionLifecycle(server, companionStore, evidenceBus, this);
        this.evidenceBus.setDimensionSupplier(() -> {
            CompanionPlayer c = this.companionLifecycle.getCompanion();
            return (c != null && !c.isRemoved())
                ? AccessPolicy.dimensionIdOf(c.serverLevel())
                : AccessPolicy.DEFAULT_DIMENSION;
        });
        this.actionExecutor = new ActionExecutor(accessPolicy, operationJournal);
        this.eventCursor = new EventCursor();
        this.actionControl = new ActionControl(
            ownerRegistry,
            accessPolicy,
            operationJournal,
            actionExecutor,
            (type, fields) -> eventCursor.publish(type, serverTickCount, fields)
        );
        List<CompanionStore.UnresolvedOpRecord> restoredUnresolved = this.companionStore.listUnresolvedOps();
        boolean hadPersistedStopped = this.companionStore.isStopped();
        boolean effectiveStopped = shouldKeepStoppedOnStartup(hadPersistedStopped, restoredUnresolved);
        long persistedStopGen = this.companionStore.getStopGeneration();
        String effectiveStopReason = effectiveStopped ? this.companionStore.getStopReason() : "";
        var persistedTodos = this.companionStore.listStoppedTodos();
        if (hadPersistedStopped && !effectiveStopped) {
            this.companionStore.setStopState(false, persistedStopGen, "", persistedTodos);
            LOGGER.info("Cleared stale persisted stop lock on startup (no unresolved in-flight ops; {} historical todo(s) preserved)", persistedTodos.size());
        }
        this.actionControl.restorePersistedState(
            effectiveStopped,
            persistedStopGen,
            effectiveStopReason,
            persistedTodos
        );
        this.lastPersistedStopped = effectiveStopped;
        this.lastPersistedStopGen = persistedStopGen;
        Set<String> initUnresolvedIds = new HashSet<>();
        for (CompanionStore.UnresolvedOpRecord op : restoredUnresolved) {
            if (op.opId() != null) initUnresolvedIds.add(op.opId());
        }
        this.lastPersistedUnresolvedOpIds = Set.copyOf(initUnresolvedIds);
        this.actionControl.setEvidenceBus(this.evidenceBus);
        this.actionControl.addStateChangeListener(this::persistDurableState);
        this.operationJournal.addStateChangeListener(this::persistDurableState);

        this.operationJournal.addLateEvidenceListener(op -> {
            Map<String, Object> fields = new LinkedHashMap<>();
            fields.put("op_id", op.opId);
            fields.put("job_id", op.jobId);
            fields.put("taken_count", op.takenCount);
            fields.put("put_count", op.putCount);
            fields.put("dropped_count", op.droppedCount);
            fields.put("delivered_count", op.deliveredCount);
            fields.put("effects", op.effects.wire());
            fields.put("late_evidence_applied", true);
            eventCursor.publish("late_evidence", serverTickCount, fields);
        });

        this.mcpEndpoint = new LocalMcpEndpoint(
            this,
            MOD_VERSION,
            homePaths
        );
        this.companionLifecycle.setSkinSyncCallback(this::broadcastCurrentSkin);
        this.setIdleLookListener((companion, owner) -> companion.tickIdleLook(owner));
        this.setSpeakListener(ev ->
            GeminiNetwork.broadcastSpeak(server, ev.text(), ev.emotion(), ev.intensity(), serverTickCount));
        this.setStopSpeechCallback(() ->
            GeminiNetwork.broadcastTtsControl(server, "stop", null, null));
        this.stateLoaded = true;
        publishStatusSnapshot();
    }

    public void setIdleLookListener(@Nullable BiConsumer<CompanionPlayer, ServerPlayer> listener) {
        this.idleLookListener = listener;
    }

    public void setSpeakListener(@Nullable Consumer<ActionExecutor.SpeakEvent> listener) {
        this.speakListener = listener;
        this.actionExecutor.setSpeakListener(listener);
    }

    public void setStopSpeechCallback(@Nullable Runnable callback) {
        this.stopSpeechCallback = callback;
    }

    private void invokeStopSpeechCallback() {
        Runnable cb = this.stopSpeechCallback;
        if (cb != null) {
            try {
                cb.run();
            } catch (Exception e) {
                LOGGER.warn("stopSpeechCallback failed", e);
            }
        }
    }

    public record PersistenceMetrics(
        long totalCalls,
        long flushes,
        long skippedNoOp,
        long lastFlushNanos,
        long maxFlushNanos
    ) {}

    private long persistTotalCalls = 0L;
    private long persistFlushCount = 0L;
    private long persistSkippedNoOpCount = 0L;
    private long persistLastFlushNanos = 0L;
    private long persistMaxFlushNanos = 0L;

    public PersistenceMetrics getPersistenceMetrics() {
        return new PersistenceMetrics(
            persistTotalCalls, persistFlushCount, persistSkippedNoOpCount,
            persistLastFlushNanos, persistMaxFlushNanos
        );
    }

    private void persistDurableState() {
        if (!stateLoaded || companionStore.isWriteBlockedByUnknownSchema()) {
            return;
        }
        Runnable writeTask = () -> {
            if (companionStore.isWriteBlockedByUnknownSchema()) {
                return;
            }
            persistTotalCalls++;
            boolean curStopped = actionControl.isStopped();
            long curStopGen = actionControl.getStopGeneration();
            List<CompanionStore.UnresolvedOpRecord> unresolved = operationJournal.exportUnresolvedRecords();
            Set<String> curUnresolvedIds = new HashSet<>();
            for (CompanionStore.UnresolvedOpRecord rec : unresolved) {
                if (rec.opId() != null) curUnresolvedIds.add(rec.opId());
            }
            boolean forceSyncFlush = shouldFlushSynchronously(
                lastPersistedStopped, lastPersistedStopGen, lastPersistedUnresolvedOpIds,
                curStopped, curStopGen, curUnresolvedIds
            );

            boolean anyChanged = companionStore.setStopState(
                curStopped,
                curStopGen,
                actionControl.getStopReason(),
                actionControl.exportStoppedTodos()
            );
            anyChanged |= companionStore.setUnresolvedOps(unresolved);
            anyChanged |= companionStore.setEnvironmentMemories(environmentMemory.exportRecords());

            lastPersistedStopped = curStopped;
            lastPersistedStopGen = curStopGen;
            lastPersistedUnresolvedOpIds = Set.copyOf(curUnresolvedIds);

            if (!anyChanged && !companionStore.isDirty()) {
                persistSkippedNoOpCount++;
                return;
            }
            if (!forceSyncFlush) {
                // Normal per-op transitions only mark SavedData dirty; avoid main-thread disk flush storms.
                companionStore.setDirty();
                persistSkippedNoOpCount++;
                return;
            }
            long t0 = System.nanoTime();
            server.overworld().getDataStorage().save();
            long elapsed = Math.max(0L, System.nanoTime() - t0);
            persistFlushCount++;
            persistLastFlushNanos = elapsed;
            if (elapsed > persistMaxFlushNanos) {
                persistMaxFlushNanos = elapsed;
            }
        };
        if (server.isSameThread()) {
            writeTask.run();
        } else {
            server.execute(writeTask);
        }
    }

    public void start() {
        try {
            homePaths.ensureExists();
            currentSkin = CompanionSkinCodec.loadConfiguredSkin(homePaths);
            GeminiCommands.setSkinHandler(new GeminiCommands.SkinHandler() {
                @Override
                public CompanionSkinCodec.SkinPayload current() {
                    return ensureCurrentSkin();
                }

                @Override
                public CompanionSkinCodec.SkinPayload reload() {
                    return reloadSkin();
                }

                @Override
                public CompanionSkinCodec.SkinPayload set(Path sourcePng, @Nullable String modelOverride) throws IOException {
                    return setSkin(sourcePng, modelOverride);
                }

                @Override
                public CompanionSkinCodec.SkinPayload reset() throws IOException {
                    return resetSkin();
                }
            });
            mcpEndpoint.start();
            writeRuntimeEndpointFile();
            running = true;
            LOGGER.info("GeminiOVO MCP endpoint listening at {} (world_id={})",
                mcpEndpoint.getUrl(), worldId);
        } catch (IOException e) {
            LOGGER.error("Failed to start GeminiOVO MCP endpoint", e);
        }
    }

    public void stop() {
        running = false;
        GeminiCommands.setSkinHandler(null);
        try {
            actionControl.onWorldInterrupted(serverTickCount, companionLifecycle.getCompanion());
            companionLifecycle.onServerStopping();
            if (!companionStore.isWriteBlockedByUnknownSchema()) {
                companionStore.syncProtectionsFrom(accessPolicy);
                companionStore.setStopState(
                    actionControl.isStopped(),
                    actionControl.getStopGeneration(),
                    actionControl.getStopReason(),
                    actionControl.exportStoppedTodos()
                );
                companionStore.setUnresolvedOps(operationJournal.exportUnresolvedRecords());
                companionStore.setEnvironmentMemories(environmentMemory.exportRecords());
                companionStore.setDirty();
            }
            server.overworld().getDataStorage().save();
        } catch (Exception e) {
            LOGGER.warn("Error saving GeminiOVO state during server stop", e);
        } finally {
            stateLoaded = false;
        }
        eventCursor.clear();
        mcpEndpoint.stop();
        deleteRuntimeEndpointFile();
        LOGGER.info("GeminiOVO runtime stopped cleanly (world_id={})", worldId);
    }

    public void onTickStart() {
        tickStartNs = System.nanoTime();
    }

    public static TickIntentOwner arbitrateTickIntent(
        boolean ownerStopped,
        boolean companionAlive,
        boolean inFlightMenuOrWrite,
        java.util.function.BooleanSupplier isStoppedNow,
        java.util.function.BooleanSupplier hasActivePlanNow,
        Runnable onStopYield,
        java.util.function.BooleanSupplier tryRunSelfRescue,
        Runnable runActionControlTick
    ) {
        if (ownerStopped) {
            onStopYield.run();
            return TickIntentOwner.STOP;
        }
        if (companionAlive && !inFlightMenuOrWrite && tryRunSelfRescue.getAsBoolean()) {
            return TickIntentOwner.SELF_RESCUE;
        }
        runActionControlTick.run();
        if (isStoppedNow.getAsBoolean()) {
            onStopYield.run();
            return TickIntentOwner.STOP;
        }
        return hasActivePlanNow.getAsBoolean() ? TickIntentOwner.PLAN : TickIntentOwner.IDLE;
    }

    public void onTickEnd() {
        if (!running) return;
        serverTickCount++;
        evidenceBus.setCurrentTick(serverTickCount);

        ServerLevel overworld = server.overworld();
        reconcilePendingPickupTouches();
        operationJournal.reconcileAtTick(serverTickCount);

        CompanionPlayer companion = companionLifecycle.getCompanion();
        boolean companionPresent = companion != null && !companion.isRemoved();
        boolean companionAlive = companionPresent && companion.isAlive();
        ServerLevel compLevel = companionPresent ? companion.serverLevel() : overworld;
        ServerPlayer owner = findBoundOwner();
        boolean inFlightMenuOrWrite = actionControl.hasInFlightWriteStep()
            || (companionPresent && companion.containerMenu != null && !companion.containerMenu.getCarried().isEmpty());

        // Intent runs BEFORE physics so intent -> physics -> vanilla sync execute in the same tick.
        lastTickIntentOwner = arbitrateTickIntent(
            actionControl.isStopped(),
            companionAlive,
            inFlightMenuOrWrite,
            actionControl::isStopped,
            () -> actionControl.getActiveJobId() != null,
            () -> {
                resetIdleDropSweep();
                if (companionPresent) {
                    companion.stopAllAutonomousInput();
                    selfRescueController.tick(compLevel, companion, accessPolicy, true, inFlightMenuOrWrite, serverTickCount);
                    lastRescueKind = SelfRescueController.RescueKind.YIELDED_STOPPED;
                }
            },
            () -> {
                boolean suppressDefensiveEat = actionControl.isExplicitEatActive();
                boolean inCombat = actionControl.isAttackActive();
                SelfRescueController.RescueResult rRes = selfRescueController.tick(
                    compLevel, companion, accessPolicy, false, false, suppressDefensiveEat, inCombat, serverTickCount
                );
                if (rRes.kind() != lastRescueKind) {
                    lastRescueKind = rRes.kind();
                    if (rRes.active()) {
                        resetIdleDropSweep();
                        Map<String, Object> fields = new LinkedHashMap<>();
                        fields.put("kind", rRes.kind().name().toLowerCase(Locale.ROOT));
                        fields.put("detail", rRes.detail());
                        if (rRes.retreatTarget() != null) {
                            fields.put("retreat_target", posToMap(rRes.retreatTarget()));
                        }
                        eventCursor.publish("self_rescue", serverTickCount, fields);
                    }
                }
                return rRes.active();
            },
            () -> actionControl.onServerTick(server, compLevel, worldId, serverTickCount, companion, owner)
        );

        if (lastTickIntentOwner == TickIntentOwner.IDLE && companionAlive && !inFlightMenuOrWrite) {
            boolean sweeping = tickIdleDropSweep(compLevel, companion);
            if (!sweeping) {
                BiConsumer<CompanionPlayer, ServerPlayer> lookHook = this.idleLookListener;
                if (lookHook != null) {
                    lookHook.accept(companion, owner);
                }
            }
        } else {
            resetIdleDropSweep();
        }

        if (companionPresent) {
            companion.tickCompanionPhysics();
            physicsAdvanceCount.incrementAndGet();
        }
        reconcilePendingPickupTouches();
        operationJournal.reconcileAtTick(serverTickCount);

        if (tickStartNs > 0L) {
            double durMs = (System.nanoTime() - tickStartNs) / 1_000_000.0;
            synchronized (tickSamplesMs) {
                tickSamplesMs[tickSampleIndex] = durMs;
                tickSampleIndex = (tickSampleIndex + 1) % tickSamplesMs.length;
                if (tickSampleCount < tickSamplesMs.length) tickSampleCount++;
                if (durMs > maxMainThreadStallMs) maxMainThreadStallMs = durMs;
            }
        }
        publishStatusSnapshot();
    }

    private void resetIdleDropSweep() {
        idleDropTargetUuid = null;
        idleDropTargetStartTick = -1L;
        idleDropPathFollower.reset();
    }

    private boolean tickIdleDropSweep(ServerLevel level, CompanionPlayer companion) {
        if (!ActionExecutor.hasFreeInventorySpace(companion, null)) {
            resetIdleDropSweep();
            return false;
        }
        idleDropCooldownUntilTick.entrySet().removeIf(e -> serverTickCount >= e.getValue());
        ItemEntity target = null;
        if (idleDropTargetUuid != null) {
            var ent = level.getEntity(idleDropTargetUuid);
            if (ent instanceof ItemEntity ie && !ie.isRemoved() && ie.isAlive() && !ie.getItem().isEmpty()
                && !companion.isIgnoringPickup(ie.getUUID())
                && ie.position().distanceToSqr(companion.position()) <= 36.0
                && ActionExecutor.isSafeDropPosition(level, ie.blockPosition())
                && ActionExecutor.hasFreeInventorySpace(companion, ie.getItem())
                && (serverTickCount - idleDropTargetStartTick) < 60L) {
                target = ie;
            } else {
                if (ent instanceof ItemEntity ie && (serverTickCount - idleDropTargetStartTick) >= 60L) {
                    idleDropCooldownUntilTick.put(ie.getUUID(), serverTickCount + 100L);
                }
                resetIdleDropSweep();
            }
        }
        if (target == null) {
            if (serverTickCount % 4L != 0L) {
                return false;
            }
            target = ActionExecutor.findNearestReachableDrop(
                level, companion, companion.position(), 5.0, null, null, idleDropCooldownUntilTick.keySet()
            );
            if (target == null) {
                return false;
            }
            idleDropTargetUuid = target.getUUID();
            idleDropTargetStartTick = serverTickCount;
        }
        ActionExecutor.DropStepKind kind = ActionExecutor.stepTowardDrop(
            level, companion, target, idleDropPathFollower, accessPolicy
        );
        if (kind == ActionExecutor.DropStepKind.BLOCKED) {
            idleDropCooldownUntilTick.put(target.getUUID(), serverTickCount + 100L);
            resetIdleDropSweep();
            companion.releaseAutonomousMovement();
            return false;
        }
        if (kind == ActionExecutor.DropStepKind.COLLECTED) {
            resetIdleDropSweep();
            companion.releaseAutonomousMovement();
            return false;
        }
        return true;
    }

    public void handlePlayerLoggedIn(ServerPlayer player) {
        if (player == null || player instanceof CompanionPlayer) {
            return;
        }
        if (companionLifecycle.isPresent()) {
            syncSkinToPlayer(player);
        }
        if (ownerRegistry.canManageBinding(server, player)) {
            boolean autoBound = false;
            if (!ownerRegistry.isBound()) {
                var res = ownerRegistry.bindByHost(server, player, player.getUUID(), player.getGameProfile().getName());
                if (res.ok()) {
                    autoBound = true;
                } else {
                    LOGGER.warn("Failed to auto-bind singleplayer owner {}: {}", player.getGameProfile().getName(), res.message());
                }
            }
            sendPairingMessage(player, autoBound);
        }
    }

    public void handlePlayerLoggedOut(ServerPlayer player) {
        if (player == null || player instanceof CompanionPlayer) {
            return;
        }
    }

    public void sendPairingMessage(ServerPlayer player, boolean autoBound) {
        if (player == null) return;
        String pairUrl = mcpEndpoint.getPairUrl();
        String stdUrl = mcpEndpoint.getUrl();
        String mcpConfigJson = mcpEndpoint.getMcpConfigJson();

        MutableComponent msg = Component.literal("[GeminiOVO] " + (autoBound ? "已自动认你为主人 | " : "本机配对 | "))
            .append(copyButton(
                "[复制一键链接]",
                ChatFormatting.GREEN,
                pairUrl,
                "点击复制一键配对链接（含本机密钥，可粘贴到支持直接填 URL 的客户端）：\n" + pairUrl
            ))
            .append(Component.literal(" "))
            .append(copyButton(
                "[复制标准地址]",
                ChatFormatting.AQUA,
                stdUrl,
                "点击复制标准 MCP 地址（配合 Authorization: Bearer <token> 使用）：\n" + stdUrl
            ))
            .append(Component.literal(" "))
            .append(copyButton(
                "[复制配置JSON]",
                ChatFormatting.GOLD,
                mcpConfigJson,
                "点击复制通用 mcpServers 配置 JSON"
            ))
            .append(Component.literal(" （端口与密钥已固定，配一次永久有效；随时 /geminiovo pair 查看）").withStyle(ChatFormatting.GRAY));
        player.sendSystemMessage(msg);
    }

    private static MutableComponent copyButton(String label, ChatFormatting color, String copyValue, String hoverText) {
        return Component.literal(label).withStyle(
            Style.EMPTY
                .withColor(color)
                .withUnderlined(true)
                .withClickEvent(new ClickEvent(ClickEvent.Action.COPY_TO_CLIPBOARD, copyValue))
                .withHoverEvent(new HoverEvent(HoverEvent.Action.SHOW_TEXT, Component.literal(hoverText)))
        );
    }

    public String rotateMcpToken() throws IOException {
        String newToken = mcpEndpoint.rotateToken();
        writeRuntimeEndpointFile();
        return newToken;
    }

    public void handleIncomingPlayerChat(UUID senderUuid, String senderName, String text) {
        if (text == null) return;
        boolean trustedOwner = ownerRegistry.isBoundOwner(senderUuid);
        String trimmed = text.trim().toLowerCase(Locale.ROOT);

        // Bound owner stop/resume commands take effect immediately in Mod without waiting for model (ADR 0012)!
        if (trustedOwner && isOwnerStopPhrase(text)) {
            invokeStopSpeechCallback();
            CompanionPlayer comp = companionLifecycle.getCompanion();
            actionControl.triggerStop("owner_chat_stop", serverTickCount, comp);
            if (comp != null && !comp.isRemoved()) {
                selfRescueController.tick(comp.serverLevel(), comp, accessPolicy, true, serverTickCount);
                lastRescueKind = SelfRescueController.RescueKind.YIELDED_STOPPED;
            }
            publishStatusSnapshot();
        } else if (trustedOwner && isOwnerResumePhrase(text)) {
            actionControl.unlockByBoundOwnerInGame(senderUuid, "owner_chat", serverTickCount);
            publishStatusSnapshot();
        }

        Map<String, Object> fields = new LinkedHashMap<>();
        fields.put("sender_uuid", senderUuid.toString());
        fields.put("sender_name", senderName);
        fields.put("text", text);
        fields.put("trusted_owner", trustedOwner);
        eventCursor.publish(trustedOwner ? "owner_chat" : "player_chat", serverTickCount, fields);
    }

    /**
     * Captures pre-touch baseline right BEFORE vanilla ItemEntity.playerTouch() runs Inventory.add().
     * Required because vanilla Minecraft skips PlayerEvent.ItemPickupEvent when a stack is only
     * partially picked up (Inventory.add returns false when remaining count > 0).
     */
    public void handleBeforeItemPickup(ServerPlayer picker, ItemEntity itemEntity) {
        if (picker == null || itemEntity == null || itemEntity.isRemoved()) return;
        String opId = operationJournal.findDeliveryOpByEntity(itemEntity.getUUID());
        if (opId == null) return;
        ItemStack stack = itemEntity.getItem();
        if (stack.isEmpty()) return;
        String itemId = PacketEvidenceBus.itemIdOf(stack);
        // Avoid duplicate baseline for same (picker, entity) before reconcile runs
        for (PendingPickupTouch t : pendingPickupTouches) {
            if (t.itemEntity == itemEntity && t.picker.getUUID().equals(picker.getUUID())) {
                return;
            }
        }
        pendingPickupTouches.add(new PendingPickupTouch(
            opId,
            picker,
            itemEntity,
            itemId,
            stack.getCount(),
            CompanionLifecycle.countInventoryItem(picker, itemId)
        ));
    }

    public void reconcilePendingPickupTouches() {
        if (pendingPickupTouches.isEmpty()) return;
        List<PendingPickupTouch> batch = new ArrayList<>(pendingPickupTouches);
        pendingPickupTouches.clear();
        for (PendingPickupTouch touch : batch) {
            int postEntityCount = (touch.itemEntity.isRemoved() || touch.itemEntity.getItem().isEmpty())
                ? 0 : touch.itemEntity.getItem().getCount();
            int entityDelta = Math.max(0, touch.preEntityCount - postEntityCount);
            int postInvCount = CompanionLifecycle.countInventoryItem(touch.picker, touch.itemId);
            int invDelta = Math.max(0, postInvCount - touch.prePickerInvCount);
            int transferred = Math.min(entityDelta, invDelta);
            if (transferred <= 0) continue;

            if (ownerRegistry.isBoundOwner(touch.picker.getUUID())) {
                evidenceBus.onOwnerDeliveryPickup(
                    touch.opId,
                    touch.picker.getUUID(),
                    touch.itemEntity.getUUID(),
                    touch.itemId,
                    transferred,
                    postInvCount
                );
            } else {
                CompanionPlayer comp = companionLifecycle.getCompanion();
                if (comp == null || !comp.getUUID().equals(touch.picker.getUUID())) {
                    operationJournal.recordThirdPartyPickupSteal(touch.itemEntity.getUUID(), transferred);
                }
            }
        }
    }

    public void handleItemPickup(ServerPlayer picker, ItemEntity originalEntity, ItemStack pickedStack) {
        if (picker == null || originalEntity == null || pickedStack == null || pickedStack.isEmpty()) return;
        // Reconcile pending touch captured in EntityItemPickupEvent first to avoid double-counting full pickups
        boolean matchedPending = false;
        for (PendingPickupTouch t : pendingPickupTouches) {
            if (t.itemEntity == originalEntity && t.picker.getUUID().equals(picker.getUUID())) {
                matchedPending = true;
                break;
            }
        }
        if (matchedPending) {
            reconcilePendingPickupTouches();
            return;
        }
        String opId = operationJournal.findDeliveryOpByEntity(originalEntity.getUUID());
        if (opId == null) return;

        int pickedCount = pickedStack.getCount();
        String itemId = PacketEvidenceBus.itemIdOf(pickedStack);

        if (ownerRegistry.isBoundOwner(picker.getUUID())) {
            int ownerTotalAfter = CompanionLifecycle.countInventoryItem(picker, itemId);
            evidenceBus.onOwnerDeliveryPickup(
                opId,
                picker.getUUID(),
                originalEntity.getUUID(),
                itemId,
                pickedCount,
                ownerTotalAfter
            );
        } else {
            CompanionPlayer comp = companionLifecycle.getCompanion();
            if (comp == null || !comp.getUUID().equals(picker.getUUID())) {
                operationJournal.recordThirdPartyPickupSteal(originalEntity.getUUID(), pickedCount);
            }
        }
    }

    public void handleEntityRemoved(ItemEntity itemEntity) {
        if (itemEntity != null) {
            operationJournal.recordTrackedEntityVanished(itemEntity.getUUID());
        }
    }

    @Override
    public void onCompanionHurt(CompanionPlayer player, DamageSource source, float amount) {
        boolean hostile = source.getEntity() instanceof Enemy
            || (source.getEntity() != null && !(source.getEntity() instanceof ServerPlayer));
        BlockPosDto threatPos = source.getEntity() != null ? BlockPosDto.from(source.getEntity().blockPosition()) : null;
        selfRescueController.recordCompanionHurt(serverTickCount, threatPos, hostile);
        Map<String, Object> fields = new LinkedHashMap<>();
        fields.put("amount", amount);
        fields.put("health", player.getHealth());
        fields.put("source", source.getMsgId());
        eventCursor.publish("companion_hurt", serverTickCount, fields);
    }

    @Override
    public void onCompanionDied(CompanionPlayer player, DamageSource source) {
        actionControl.onCompanionDied(serverTickCount, player);
        Map<String, Object> fields = new LinkedHashMap<>();
        fields.put("source", source.getMsgId());
        fields.put("pos", posToMap(BlockPosDto.from(player.blockPosition())));
        eventCursor.publish("companion_died", serverTickCount, fields);
    }

    @Nullable
    public ServerPlayer findBoundOwner() {
        UUID ownerUuid = ownerRegistry.getOwnerUuid();
        if (ownerUuid == null) return null;
        ServerPlayer online = server.getPlayerList().getPlayer(ownerUuid);
        return online;
    }

    public <T> T runOnServerThread(Callable<T> task) {
        if (server.isSameThread()) {
            try {
                return task.call();
            } catch (Exception e) {
                throw new RuntimeException(e);
            }
        }
        CompletableFuture<T> fut = new CompletableFuture<>();
        server.execute(() -> {
            try {
                fut.complete(task.call());
            } catch (Throwable t) {
                fut.completeExceptionally(t);
            }
        });
        try {
            return fut.get(25, TimeUnit.SECONDS);
        } catch (Exception e) {
            throw new RuntimeException("Server thread execution failed: " + e.getMessage(), e);
        }
    }

    // --- Accessors ---
    public HomePaths getHomePaths() { return homePaths; }
    public OwnerRegistry getOwnerRegistry() { return ownerRegistry; }
    public AccessPolicy getAccessPolicy() { return accessPolicy; }
    public CompanionStore getCompanionStore() { return companionStore; }
    public PacketEvidenceBus getEvidenceBus() { return evidenceBus; }
    public OperationJournal getOperationJournal() { return operationJournal; }
    public EnvironmentMemory getEnvironmentMemory() { return environmentMemory; }
    public SelfRescueController getSelfRescueController() { return selfRescueController; }
    public CompanionLifecycle getCompanionLifecycle() { return companionLifecycle; }
    public ActionControl getActionControl() { return actionControl; }
    public long getServerTickCount() { return serverTickCount; }
    public TickIntentOwner getLastTickIntentOwner() { return lastTickIntentOwner; }
    public long getPhysicsAdvanceCount() { return physicsAdvanceCount.get(); }
    public String getWorldId() { return worldId; }
    public String getEndpointUrl() { return mcpEndpoint.getUrl(); }
    public String getPairUrl() { return mcpEndpoint.getPairUrl(); }
    public String getMcpConfigJson() { return mcpEndpoint.getMcpConfigJson(); }

    public CompanionSkinCodec.SkinPayload getCurrentSkin() {
        return ensureCurrentSkin();
    }

    public CompanionSkinCodec.SkinPayload reloadSkin() {
        CompanionSkinCodec.SkinPayload loaded = CompanionSkinCodec.loadConfiguredSkin(homePaths);
        currentSkin = loaded;
        skinRevision.incrementAndGet();
        broadcastCurrentSkin();
        return loaded;
    }

    public CompanionSkinCodec.SkinPayload setSkin(Path sourcePng, @Nullable String modelOverride) throws IOException {
        CompanionSkinCodec.SkinPayload installed = CompanionSkinCodec.installSkinFile(homePaths, sourcePng, modelOverride);
        currentSkin = installed;
        skinRevision.incrementAndGet();
        broadcastCurrentSkin();
        return installed;
    }

    public CompanionSkinCodec.SkinPayload resetSkin() throws IOException {
        CompanionSkinCodec.SkinPayload reset = CompanionSkinCodec.resetSkinFile(homePaths);
        currentSkin = reset;
        skinRevision.incrementAndGet();
        broadcastCurrentSkin();
        return reset;
    }

    private CompanionSkinCodec.SkinPayload ensureCurrentSkin() {
        CompanionSkinCodec.SkinPayload skin = currentSkin;
        if (skin == null) {
            skin = CompanionSkinCodec.loadConfiguredSkin(homePaths);
            currentSkin = skin;
        }
        return skin;
    }

    private void syncSkinToPlayer(ServerPlayer player) {
        CompanionSkinCodec.SkinPayload skin = ensureCurrentSkin();
        GeminiNetwork.sendSkinSyncTo(
            player,
            companionLifecycle.getCompanionUuid(),
            skin.modelName(),
            skinRevision.get(),
            skin.custom() ? skin.pngBytes() : new byte[0]
        );
    }

    private void broadcastCurrentSkin() {
        CompanionSkinCodec.SkinPayload skin = ensureCurrentSkin();
        GeminiNetwork.broadcastSkinSync(
            server,
            companionLifecycle.getCompanionUuid(),
            skin.modelName(),
            skinRevision.get(),
            skin.custom() ? skin.pngBytes() : new byte[0]
        );
    }

    // --- LocalMcpEndpoint.ToolDispatcher (exact 12 generic tools from contract.json) ---

    @Override
    public List<Map<String, Object>> listToolDefinitions() {
        return buildToolDefinitions();
    }

    public static List<Map<String, Object>> buildToolDefinitions() {
        List<String> stepTypes = List.copyOf(ActionRegistry.allTypes());
        Map<String, Object> stepArraySchema = Map.of(
            "type", "array",
            "description", "Ordered plan steps. Common keys: id, type, pos{x,y,z}, radius, block_ids, item_id/item_tag, count, slot, face, hand, auto_approach(default true), auto_equip, on_fail, condition(!, free_slots_lt, durability_lt, health_lt, food_lt, has_item:#tag), then_steps, else_steps, body_steps, max_iterations. Full params: observe(scope='actions', query=<type>).",
            "items", Map.of(
                "type", "object",
                "properties", Map.of(
                    "type", Map.of("type", "string", "enum", stepTypes)
                )
            )
        );
        Map<String, Object> observeProps = new LinkedHashMap<>();
        observeProps.put("scope", Map.of("type", "string", "enum", List.of(
            "world", "inventory", "container", "recipes", "menu", "catalog", "memory",
            "blocks", "schematic", "actions", "all"
        )));
        observeProps.put("radius", Map.of("type", "integer"));
        observeProps.put("vertical_radius", Map.of("type", "integer"));
        observeProps.put("block_pos", Map.of("type", "object"));
        observeProps.put("item_filter", Map.of("type", "string"));
        observeProps.put("recipe_id", Map.of("type", "string"));
        observeProps.put("item_tag", Map.of("type", "string"));
        observeProps.put("preferred_type", Map.of("type", "string"));
        observeProps.put("requested_count", Map.of("type", "integer"));
        observeProps.put("workstation_radius", Map.of("type", "integer"));
        observeProps.put("dimension", Map.of("type", "string"));
        observeProps.put("kind", Map.of("type", "string", "enum", List.of("items", "blocks", "recipes", "tags")));
        observeProps.put("query", Map.of("type", "string"));
        observeProps.put("name", Map.of("type", "string"));
        observeProps.put("mod_id", Map.of("type", "string"));
        observeProps.put("tag", Map.of("type", "string"));
        observeProps.put("detail", Map.of("type", "string", "enum", List.of("summary", "full")));
        observeProps.put("include_terrain", Map.of("type", "boolean"));
        observeProps.put("include_menu", Map.of("type", "boolean"));
        observeProps.put("public_chat", Map.of("type", "boolean"));
        observeProps.put("limit", Map.of("type", "integer"));
        observeProps.put("offset", Map.of("type", "integer"));

        return List.of(
            toolDef("companion_join", "Join the persistent survival companion into the current world save (idempotent).",
                Map.of("request_id", Map.of("type", "string")), List.of()),
            toolDef("companion_leave", "Save and disconnect the companion cleanly, releasing its chunk loading.",
                Map.of("request_id", Map.of("type", "string")), List.of()),
            toolDef("companion_status", "Read current companion survival state, binding, stop lock, Kotlin engine, and optional runtime metrics.",
                Map.of("include_metrics", Map.of("type", "boolean")), List.of()),
            toolDef("observe", "Read-only observation of world, inventory, allowed container, menu, catalog, actions metadata, memory, or recipes. Never loads unloaded chunks.",
                observeProps, List.of("scope")),
            toolDef("plan_submit", "Submit a bounded composable action plan executed by the Kotlin PlanEngine with idempotent request_id. Writes require explicit budget; query per-action params via observe(scope='actions', query=<type>).",
                Map.of(
                    "request_id", Map.of("type", "string"),
                    "goal", Map.of("type", "string"),
                    "priority", Map.of("type", "string", "enum", List.of("normal", "preempt", "urgent")),
                    "budget", Map.of("type", "object"),
                    "steps", stepArraySchema
                ), List.of("request_id", "steps")),
            toolDef("plan_query", "Query status, verified receipt, Kotlin decision trace, and metrics for a submitted plan. Use detail='summary' for compact progress.",
                Map.of(
                    "job_id", Map.of("type", "string"),
                    "request_id", Map.of("type", "string"),
                    "detail", Map.of("type", "string", "enum", List.of("summary", "full"))
                ), List.of()),
            toolDef("plan_modify", "Modify unstarted tail steps of a plan with optimistic revision check (expected_rev); preserves completed work and unresolved ops.",
                Map.of(
                    "job_id", Map.of("type", "string"),
                    "expected_rev", Map.of("type", "integer"),
                    "tail_steps", stepArraySchema
                ), List.of("job_id", "expected_rev", "tail_steps")),
            toolDef("stop", "Immediately halt companion execution locally, release inputs, and retain in-flight ops for late receipts.",
                Map.of("reason", Map.of("type", "string")), List.of()),
            toolDef("resume", "Unlock stop lock only with explicit bound-owner confirmation; never resurrects invalidated plans.",
                Map.of(
                    "owner_confirmed", Map.of("type", "boolean"),
                    "confirmation_source", Map.of("type", "string")
                ), List.of("owner_confirmed")),
            toolDef("get_events", "Read or long-poll companion events using a monotonic cursor. Use wait_mode='attention' and summary=true to coalesce routine progress.",
                Map.of(
                    "after", Map.of("type", "integer"),
                    "wait_s", Map.of("type", "number"),
                    "wait_mode", Map.of("type", "string", "enum", List.of("immediate", "attention")),
                    "summary", Map.of("type", "boolean"),
                    "full_state", Map.of("type", "boolean")
                ), List.of()),
            toolDef("say", "Send a natural in-game chat message as the companion (with optional TTS emotion/intensity).",
                Map.of(
                    "text", Map.of("type", "string"),
                    "reply_to", Map.of("type", "integer"),
                    "emotion", Map.of("type", "string"),
                    "intensity", Map.of("type", "number")
                ), List.of("text")),
            toolDef("protection", "List or update private chests and protected zones (double chests enforced symmetrically).",
                Map.of(
                    "action", Map.of("type", "string", "enum", List.of("list", "set_private_chest", "remove_private_chest", "set_zone", "remove_zone")),
                    "pos", Map.of("type", "object"),
                    "min", Map.of("type", "object"),
                    "max", Map.of("type", "object"),
                    "name", Map.of("type", "string"),
                    "dimension", Map.of("type", "string")
                ), List.of("action"))
        );
    }

    private static Map<String, Object> toolDef(String name, String description, Map<String, Object> properties, List<String> required) {
        Map<String, Object> schema = new LinkedHashMap<>();
        schema.put("type", "object");
        schema.put("properties", properties);
        if (!required.isEmpty()) {
            schema.put("required", required);
        }
        return Map.of("name", name, "description", description, "inputSchema", schema);
    }

    @Override
    public Map<String, Object> callTool(String toolName, JsonObject args) {
        totalMcpRoundtrips.incrementAndGet();
        // get_events blocks on HTTP worker thread (never on game thread!)
        if ("get_events".equals(toolName)) {
            return handleGetEvents(args);
        }
        if ("companion_status".equals(toolName)) {
            Map<String, Object> snap = cachedStatusSnapshot;
            if (!snap.isEmpty()) {
                boolean includeMetrics = args != null && args.has("include_metrics") && !args.get("include_metrics").isJsonNull()
                    && args.get("include_metrics").getAsBoolean();
                if (!includeMetrics) {
                    return snap;
                }
                Map<String, Object> copy = new LinkedHashMap<>(snap);
                copy.put("metrics", cachedMetricsSnapshot);
                return copy;
            }
        }
        if ("plan_query".equals(toolName)) {
            Map<String, Object> res = handlePlanQueryOffThread(args);
            if (res != null) {
                return res;
            }
        }
        return runOnServerThread(() -> {
            if (!"stop".equals(toolName)) {
                boolean isProtectionWrite = "protection".equals(toolName)
                    && args != null
                    && args.has("action")
                    && !args.get("action").isJsonNull()
                    && !"list".equalsIgnoreCase(args.get("action").getAsString().trim());
                boolean isWritable = "plan_submit".equals(toolName)
                    || "plan_modify".equals(toolName)
                    || "companion_join".equals(toolName)
                    || "companion_leave".equals(toolName)
                    || "say".equals(toolName)
                    || "resume".equals(toolName)
                    || isProtectionWrite;
                boolean isSchemaBlockedMutating = "plan_submit".equals(toolName)
                    || "plan_modify".equals(toolName)
                    || "companion_join".equals(toolName)
                    || "say".equals(toolName)
                    || isProtectionWrite;
                if ((!stateLoaded || !running) && isWritable) {
                    return error("WORLD_NOT_READY", "World state is loading or shutting down");
                }
                if (companionStore.isWriteBlockedByUnknownSchema() && isSchemaBlockedMutating) {
                    return error("WORLD_NOT_READY",
                        "World save uses unsupported schemaVersion=" + companionStore.getLoadedSchemaVersion()
                            + "; writes blocked to preserve data");
                }
            }
            return switch (toolName) {
                case "companion_join" -> handleCompanionJoin();
                case "companion_leave" -> handleCompanionLeave();
                case "companion_status" -> handleCompanionStatus(args);
                case "observe" -> handleObserve(args);
                case "plan_submit" -> handlePlanSubmit(args);
                case "plan_query" -> handlePlanQuery(args);
                case "plan_modify" -> handlePlanModify(args);
                case "stop" -> handleStop(args);
                case "resume" -> handleResume(args);
                case "say" -> handleSay(args);
                case "protection" -> handleProtection(args);
                default -> error("INVALID_PARAMS", "Unknown MCP tool: " + toolName);
            };
        });
    }

    private Map<String, Object> handleCompanionJoin() {
        ownerRegistry.reload();
        if (!ownerRegistry.isBound()) {
            return error("OWNER_NOT_BOUND", "Local owner binding missing; bind owner before joining companion");
        }
        CompanionLifecycle.JoinResult res = companionLifecycle.join(findBoundOwner());
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("ok", true);
        out.put("companion_uuid", res.companionUuid().toString());
        out.put("companion_name", res.companionName());
        out.put("already_present", res.alreadyPresent());
        out.put("spawned_fresh", res.spawnedFresh());
        out.put("position", posToMap(res.position()));
        out.put("world_id", worldId);
        out.put("inventory_summary", itemsToMaps(res.inventorySummary()));
        boolean isStopped = actionControl.isStopped();
        out.put("stopped", isStopped);
        if (isStopped) {
            out.put("stop_reason", actionControl.getStopReason());
            out.put("stop_warning", "Companion is currently stop-locked (" + actionControl.getStopReason()
                + "). Bound owner must say '继续' or run /geminiovo resume in game to unlock.");
        }
        publishStatusSnapshot();
        return out;
    }

    private Map<String, Object> handleCompanionLeave() {
        selfRescueController.cancelActiveRescue(companionLifecycle.getCompanion());
        actionControl.onWorldInterrupted(serverTickCount, companionLifecycle.getCompanion());
        CompanionLifecycle.LeaveResult res = companionLifecycle.leave(true);
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("ok", true);
        out.put("companion_uuid", res.companionUuid().toString());
        out.put("was_present", res.wasPresent());
        out.put("saved", res.saved());
        out.put("chunks_released", res.chunksReleased());
        return out;
    }

    private void publishStatusSnapshot() {
        CompanionPlayer comp = companionLifecycle.getCompanion();
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("ok", true);
        out.put("world_ready", running && stateLoaded);
        out.put("world_id", worldId);
        out.put("world_name", worldName);
        out.put("instance_id", mcpEndpoint.getInstanceId());
        out.put("owner_bound", ownerRegistry.isBound());
        out.put("owner_uuid", ownerRegistry.getOwnerUuid() == null ? null : ownerRegistry.getOwnerUuid().toString());
        out.put("owner_name", ownerRegistry.getOwnerName());
        out.put("companion_present", companionLifecycle.isPresent());
        out.put("companion_uuid", companionLifecycle.getCompanionUuid().toString());
        out.put("companion_name", companionLifecycle.getCompanionName());
        out.put("alive", companionLifecycle.isAlive());
        out.put("health", comp != null ? comp.getHealth() : 0.0);
        out.put("food_level", comp != null ? comp.getFoodData().getFoodLevel() : 0);
        out.put("position", comp != null ? posToMap(BlockPosDto.from(comp.blockPosition())) : null);
        out.put("stopped", actionControl.isStopped());
        out.put("self_rescue_kind", selfRescueController.getActiveKind().name().toLowerCase(Locale.ROOT));
        out.put("active_job_id", actionControl.getActiveJobId());
        out.put("queued_job_ids", actionControl.listQueuedJobIds());
        out.put("stopped_todo_job_ids", actionControl.listStoppedTodoJobIds());
        out.put("unresolved_ops", unresolvedOpsToMaps(operationJournal.listUnresolvedRecords()));
        out.put("kotlin_engine", Map.of(
            "language", "kotlin",
            "kotlin_version", KOTLIN_VERSION,
            "active", true
        ));
        cachedStatusSnapshot = java.util.Collections.unmodifiableMap(out);
        cachedMetricsSnapshot = java.util.Collections.unmodifiableMap(buildMetricsMap());
    }

    private Map<String, Object> handleCompanionStatus(JsonObject args) {
        ownerRegistry.reload();
        publishStatusSnapshot();
        Map<String, Object> out = new LinkedHashMap<>(cachedStatusSnapshot);
        if (args.has("include_metrics") && !args.get("include_metrics").isJsonNull() && args.get("include_metrics").getAsBoolean()) {
            out.put("metrics", cachedMetricsSnapshot);
        }
        return out;
    }

    private Map<String, Object> handleObserve(JsonObject args) {
        if (!args.has("scope") || args.get("scope").isJsonNull()) {
            return error("INVALID_PARAMS", "observe requires 'scope'");
        }
        String scope = args.get("scope").getAsString().toLowerCase(Locale.ROOT);
        int radius = args.has("radius") && !args.get("radius").isJsonNull() ? args.get("radius").getAsInt() : 16;
        String itemFilter = args.has("item_filter") && !args.get("item_filter").isJsonNull()
            ? args.get("item_filter").getAsString() : null;
        BlockPosDto blockPos = args.has("block_pos") && args.get("block_pos").isJsonObject()
            ? parsePos(args.getAsJsonObject("block_pos")) : null;

        CompanionPlayer comp = companionLifecycle.getCompanion();
        String requestedDim = args.has("dimension") && !args.get("dimension").isJsonNull()
            ? args.get("dimension").getAsString() : null;
        ServerLevel targetLevel = resolveLevel(requestedDim, comp);
        if (targetLevel == null) {
            return error("INVALID_PARAMS", "Unknown dimension: " + requestedDim);
        }
        String targetDimId = targetLevel.dimension().location().toString();
        BlockPosDto center = blockPos != null
            ? blockPos
            : (comp != null && AccessPolicy.dimensionIdOf(comp.serverLevel()).equals(targetDimId)
                ? BlockPosDto.from(comp.blockPosition())
                : BlockPosDto.from(targetLevel.getSharedSpawnPos()));

        Map<String, Object> out = new LinkedHashMap<>();
        out.put("ok", true);
        out.put("world_id", worldId);
        out.put("dimension", targetDimId);
        out.put("observed_at_tick", serverTickCount);
        out.put("snapshot_version", observationStore.currentVersion());

        if ("container".equals(scope) || "all".equals(scope)) {
            BlockPosDto targetPos = blockPos != null ? blockPos : actionExecutor.getOpenContainerPos();
            if (targetPos != null) {
                WorldObservation.ContainerObservation cObs =
                    worldObservation.observeContainer(targetLevel, targetPos, itemFilter, serverTickCount);
                if ("allowed".equals(cObs.access())
                    && ("loaded".equals(cObs.state()) || "not_container".equals(cObs.state()))) {
                    List<BlockPosDto> cluster = accessPolicy.resolveChestCluster(targetLevel, targetPos);
                    operationJournal.markRestoredContainerVerified(
                        targetDimId,
                        cluster,
                        itemFilter
                    );
                    operationJournal.reconcileLiveAtPositions(targetDimId, cluster, serverTickCount);
                }
                Map<String, Object> cMap = new LinkedHashMap<>();
                cMap.put("pos", posToMap(cObs.pos()));
                cMap.put("dimension", targetDimId);
                cMap.put("block_id", cObs.blockId());
                cMap.put("state", cObs.state());
                cMap.put("access", cObs.access());
                cMap.put("slot_limit", cObs.slotLimit());
                cMap.put("capability_source", cObs.capabilitySource());
                cMap.put("dimension_id", cObs.dimensionId());
                cMap.put("items", cObs.items() == null ? null : itemsToMaps(cObs.items()));
                out.put("container", cMap);
            } else {
                out.put("container", null);
            }
        }

        if ("world".equals(scope) || "all".equals(scope)) {
            WorldObservation.WorldSummary ws = worldObservation.observeWorld(targetLevel, center, radius, comp);
            List<Map<String, Object>> containers = new ArrayList<>();
            List<BlockPosDto> observedContainerPositions = new ArrayList<>(ws.containers().size());
            for (var c : ws.containers()) {
                // Intentionally omit 'items' key on world summaries (especially private containers!)
                Map<String, Object> cm = new LinkedHashMap<>();
                cm.put("pos", posToMap(c.pos()));
                cm.put("block_id", c.blockId());
                cm.put("access", c.access());
                containers.add(cm);
                if ("allowed".equals(c.access())) {
                    observedContainerPositions.add(c.pos());
                }
            }
            reconcileObservedRegion(
                targetLevel, targetDimId, ws.center(), ws.radius(), ws.radius(), observedContainerPositions
            );
            List<Map<String, Object>> entities = new ArrayList<>(ws.entities().size());
            for (var e : ws.entities()) {
                entities.add(entityToMap(e));
            }
            Map<String, Object> worldMap = new LinkedHashMap<>();
            worldMap.put("center", posToMap(ws.center()));
            worldMap.put("radius", ws.radius());
            worldMap.put("containers", containers);
            worldMap.put("entities", entities);
            if (ws.vitals() != null) {
                WorldObservation.WorldVitals v = ws.vitals();
                List<Map<String, Object>> nearbyDrops = new ArrayList<>(v.nearbyDrops().size());
                for (var d : v.nearbyDrops()) {
                    nearbyDrops.add(entityToMap(d));
                }
                Map<String, Object> vMap = new LinkedHashMap<>();
                vMap.put("day_time", v.dayTime());
                vMap.put("is_night", v.isNight());
                vMap.put("weather", v.weather());
                vMap.put("biome", v.biome());
                vMap.put("light_level", v.lightLevel());
                vMap.put("air_supply", v.airSupply());
                vMap.put("max_air_supply", v.maxAirSupply());
                vMap.put("active_effects", v.activeEffects());
                vMap.put("armor_summary", v.armorSummary());
                vMap.put("offhand_summary", v.offhandSummary());
                vMap.put("nearby_drops", nearbyDrops);
                worldMap.put("vitals", vMap);
            }
            out.put("world", worldMap);
        }

        if ("inventory".equals(scope) || "all".equals(scope)) {
            out.put("inventory", itemsToMaps(worldObservation.observeInventory(comp, itemFilter)));
            if (comp != null && !comp.isRemoved()) {
                operationJournal.markRestoredInventoryVerified(itemFilter);
                WorldObservation.InventoryMenuView selfMenuView = worldObservation.observeSelfInventoryMenu(
                    comp, evidenceBus, actionExecutor.getMenuSession()
                );
                out.put("inventory_menu", selfInventoryMenuToMap(selfMenuView));
                if (itemFilter == null && comp.inventoryMenu != null && comp.inventoryMenu.slots.size() > 45) {
                    Map<Integer, PacketEvidenceBus.SlotItemSnapshot> slotSnaps = new LinkedHashMap<>();
                    for (int sIdx = 9; sIdx <= 45; sIdx++) {
                        slotSnaps.put(sIdx, PacketEvidenceBus.snapshotOf(sIdx, comp.inventoryMenu.getSlot(sIdx).getItem()));
                    }
                    PacketEvidenceBus.SlotItemSnapshot cursorSnap = PacketEvidenceBus.snapshotOf(-1, comp.inventoryMenu.getCarried());
                    boolean inFlight = actionControl.hasInFlightWriteStep()
                        || comp.isSustainedItemUseActive()
                        || comp.isUsingItem()
                        || (comp.containerMenu != null && !comp.containerMenu.getCarried().isEmpty());
                    long evSeq = evidenceBus != null ? evidenceBus.getCurrentEvidenceSeq() : 0L;
                    String sessionId = evidenceBus != null ? evidenceBus.getConnectionSessionId() : null;
                    operationJournal.reconcileObservedInventory(new OperationJournal.ObservedInventorySnapshot(
                        AccessPolicy.dimensionIdOf(comp.serverLevel()),
                        null,
                        true,
                        false,
                        inFlight,
                        slotSnaps,
                        cursorSnap,
                        sessionId,
                        evSeq,
                        evSeq,
                        serverTickCount
                    ));
                }
            }
        }

        if ("recipes".equals(scope) || "all".equals(scope)) {
            List<Map<String, Object>> recs = new ArrayList<>();
            for (var r : worldObservation.observeRecipes(server, itemFilter)) {
                recs.add(Map.of(
                    "recipe_id", r.recipeId(),
                    "type", r.type(),
                    "result_item_id", r.resultItemId(),
                    "result_count", r.resultCount()
                ));
            }
            out.put("recipes", recs);

            String recipeId = optString(args, "recipe_id");
            String itemTag = optString(args, "item_tag");
            String preferredType = optString(args, "preferred_type");
            int reqCount = args.has("requested_count") && !args.get("requested_count").isJsonNull()
                ? Math.max(1, args.get("requested_count").getAsInt()) : 1;
            int wsRadius = args.has("workstation_radius") && !args.get("workstation_radius").isJsonNull()
                ? args.get("workstation_radius").getAsInt() : 8;
            Map<String, Integer> unreservedInv = null;
            if (comp != null && !comp.isRemoved()) {
                Map<String, Integer> rawInv = new HashMap<>();
                for (var iv : CompanionLifecycle.snapshotInventory(comp)) {
                    rawInv.merge(iv.itemId(), iv.count(), Integer::sum);
                }
                unreservedInv = Map.copyOf(rawInv);
            }
            WorldObservation.RecipeQueryResult rq = worldObservation.observeRecipes(
                targetLevel, comp, recipeId, itemFilter, itemTag, preferredType, reqCount, unreservedInv, wsRadius
            );
            List<Map<String, Object>> missingList = new ArrayList<>(rq.missingIngredients().size());
            for (var mi : rq.missingIngredients()) {
                Map<String, Object> mm = new LinkedHashMap<>();
                mm.put("description", mi.description());
                mm.put("required", mi.required());
                mm.put("available", mi.available());
                mm.put("deficit", mi.deficit());
                mm.put("candidate_item_ids", mi.candidateItemIds());
                missingList.add(mm);
            }
            Map<String, Object> rc = new LinkedHashMap<>();
            rc.put("recipe_exists", rq.recipeExists());
            rc.put("recipe_id", rq.recipeId());
            rc.put("recipe_type", rq.recipeType());
            rc.put("output_item_id", rq.outputItemId());
            rc.put("output_count", rq.outputCount());
            rc.put("batches", rq.batches());
            rc.put("ingredients_ready", rq.ingredientsReady());
            rc.put("missing_ingredients", missingList);
            rc.put("workstation_required", rq.workstationRequired());
            rc.put("craftable_here", rq.craftableHere());
            rc.put("nearby_workstation_pos", rq.nearbyWorkstationPos() == null ? null : posToMap(rq.nearbyWorkstationPos()));
            rc.put("cooking_time", rq.cookingTime());
            rc.put("experience", rq.experience());
            out.put("recipe_check", rc);
        }

        if ("blocks".equals(scope)) {
            int scanRadius = args.has("radius") && !args.get("radius").isJsonNull()
                ? args.get("radius").getAsInt() : WorldObservation.DEFAULT_SCAN_RADIUS;
            int vRadius = args.has("vertical_radius") && !args.get("vertical_radius").isJsonNull()
                ? args.get("vertical_radius").getAsInt() : scanRadius;
            int limit = args.has("limit") && !args.get("limit").isJsonNull()
                ? args.get("limit").getAsInt() : WorldObservation.DEFAULT_SCAN_LIMIT;
            String tagFilter = optString(args, "tag");
            WorldObservation.BlockScanResult scan = worldObservation.observeBlocks(
                targetLevel, center, scanRadius, vRadius, itemFilter, tagFilter, limit
            );
            List<Map<String, Object>> blocks = new ArrayList<>(scan.blocks().size());
            List<BlockPosDto> observedBlockPositions = new ArrayList<>(scan.blocks().size());
            for (var b : scan.blocks()) {
                blocks.add(Map.of(
                    "pos", posToMap(b.pos()),
                    "block_id", b.blockId(),
                    "dimension", b.dimensionId(),
                    "distance", round3(b.distance())
                ));
                observedBlockPositions.add(b.pos());
            }
            reconcileObservedRegion(
                targetLevel, scan.dimensionId(), scan.center(), scan.radius(), scan.verticalRadius(), observedBlockPositions
            );
            List<Map<String, Object>> palette = new ArrayList<>(scan.palette().size());
            for (var pe : scan.palette()) {
                palette.add(Map.of(
                    "block_id", pe.blockId(),
                    "count", pe.count(),
                    "nearest_pos", posToMap(pe.nearestPos()),
                    "nearest_distance", round3(pe.nearestDistance())
                ));
            }
            Map<String, Object> bMap = new LinkedHashMap<>();
            bMap.put("center", posToMap(scan.center()));
            bMap.put("radius", scan.radius());
            bMap.put("vertical_radius", scan.verticalRadius());
            bMap.put("dimension", scan.dimensionId());
            bMap.put("block_id_filter", scan.blockIdFilter());
            bMap.put("block_tag_filter", scan.blockTagFilter());
            bMap.put("scanned_chunks", scan.scannedChunks());
            bMap.put("skipped_unloaded_chunks", scan.skippedUnloadedChunks());
            bMap.put("skipped_protected", scan.skippedProtected());
            bMap.put("truncated", scan.truncated());
            bMap.put("blocks", blocks);
            bMap.put("palette", palette);
            out.put("blocks", bMap);
        }

        if ("schematic".equals(scope)) {
            int schemRadius = args.has("radius") && !args.get("radius").isJsonNull() ? args.get("radius").getAsInt() : 4;
            boolean incTerrain = !args.has("include_terrain") || args.get("include_terrain").isJsonNull()
                || args.get("include_terrain").getAsBoolean();
            boolean incMenu = !args.has("include_menu") || args.get("include_menu").isJsonNull()
                || args.get("include_menu").getAsBoolean();
            ServerLevel compLevel = (comp != null && !comp.isRemoved()) ? comp.serverLevel() : null;
            String trackedDim = actionExecutor.getOpenContainerDimension();
            String openDim = trackedDim != null ? trackedDim : (compLevel != null ? AccessPolicy.dimensionIdOf(compLevel) : null);
            long openMenuGen = actionExecutor.getOpenContainerMenuGen();
            WorldObservation.SchematicObservation schem = worldObservation.observeSchematic(
                targetLevel, comp, actionExecutor.getOpenContainerPos(), openDim, openMenuGen, evidenceBus, schemRadius, incTerrain, incMenu
            );
            List<Map<String, Object>> mSlots = new ArrayList<>(schem.menuSlots().size());
            for (var s : schem.menuSlots()) {
                Map<String, Object> sm = new LinkedHashMap<>();
                sm.put("slot_index", s.slotIndex());
                sm.put("owner_kind", s.ownerKind());
                sm.put("item_id", s.itemId());
                sm.put("count", s.count());
                sm.put("may_pickup", s.mayPickup());
                sm.put("may_place_carried", s.mayPlaceCarried());
                mSlots.add(sm);
            }
            Map<String, Object> sMap = new LinkedHashMap<>();
            sMap.put("scope", schem.scope());
            sMap.put("dimension", schem.dimensionId());
            sMap.put("origin", schem.origin() == null ? null : posToMap(schem.origin()));
            sMap.put("radius", schem.radius());
            sMap.put("menu_open", schem.menuOpen());
            sMap.put("menu_masked_private", schem.menuMaskedPrivate());
            sMap.put("menu_ascii", schem.menuAscii());
            sMap.put("menu_slots", mSlots);
            sMap.put("terrain_ascii", schem.terrainAscii());
            sMap.put("terrain_grid", schem.terrainGrid());
            sMap.put("legend", schem.legend());
            out.put("schematic", sMap);
        }

        if ("menu".equals(scope)) {
            ServerLevel compLevel = (comp != null && !comp.isRemoved()) ? comp.serverLevel() : null;
            String trackedDim = actionExecutor.getOpenContainerDimension();
            String openDim = trackedDim != null ? trackedDim : (compLevel != null ? AccessPolicy.dimensionIdOf(compLevel) : null);
            long openMenuGen = actionExecutor.getOpenContainerMenuGen();
            WorldObservation.MenuObservation menuObs = worldObservation.observeMenu(
                comp, compLevel, actionExecutor.getOpenContainerPos(), openDim, openMenuGen, evidenceBus
            );
            List<Map<String, Object>> slots = new ArrayList<>(menuObs.slots().size());
            for (var sl : menuObs.slots()) {
                Map<String, Object> sm = new LinkedHashMap<>();
                sm.put("index", sl.index());
                sm.put("owner_kind", sl.ownerKind());
                sm.put("item", sl.item() == null ? null : itemToMap(sl.item()));
                sm.put("max_stack_size", sl.maxStackSize());
                sm.put("may_pickup", sl.mayPickup());
                sm.put("may_place_carried", sl.mayPlaceCarried());
                sm.put("slot_class", sl.slotClass());
                if (sl.confirmReason() != null) {
                    sm.put("confirm_reason", sl.confirmReason());
                }
                if (sl.confirmReasonByClickType() != null && !sl.confirmReasonByClickType().isEmpty()) {
                    sm.put("confirm_reason_by_click_type", sl.confirmReasonByClickType());
                }
                slots.add(sm);
            }
            Map<String, Integer> dataSlotMap = new LinkedHashMap<>();
            menuObs.dataSlots().forEach((k, v) -> dataSlotMap.put(String.valueOf(k), v));
            Map<String, Object> mMap = new LinkedHashMap<>();
            mMap.put("menu_open", menuObs.menuOpen());
            mMap.put("container_id", menuObs.containerId());
            mMap.put("menu_generation", menuObs.menuGeneration());
            mMap.put("open_pos", menuObs.openPos() == null ? null : posToMap(menuObs.openPos()));
            mMap.put("carried", menuObs.carried() == null ? null : itemToMap(menuObs.carried()));
            mMap.put("slots", slots);
            mMap.put("data_slots", dataSlotMap);
            mMap.put("progress_known", menuObs.progressKnown());
            out.put("menu", mMap);
        }

        if ("catalog".equals(scope)) {
            String kind = args.has("kind") && !args.get("kind").isJsonNull() ? args.get("kind").getAsString() : "items";
            String query = args.has("query") && !args.get("query").isJsonNull() ? args.get("query").getAsString() : null;
            String modId = args.has("mod_id") && !args.get("mod_id").isJsonNull() ? args.get("mod_id").getAsString() : null;
            String tag = args.has("tag") && !args.get("tag").isJsonNull() ? args.get("tag").getAsString() : null;
            String detail = args.has("detail") && !args.get("detail").isJsonNull() ? args.get("detail").getAsString() : "summary";
            int limit = args.has("limit") && !args.get("limit").isJsonNull()
                ? args.get("limit").getAsInt() : WorldObservation.DEFAULT_CATALOG_LIMIT;
            int offset = args.has("offset") && !args.get("offset").isJsonNull() ? args.get("offset").getAsInt() : 0;
            WorldObservation.CatalogObservation cat = worldObservation.observeCatalog(
                server, kind, query, modId, tag, detail, limit, offset
            );
            Map<String, Object> catMap = new LinkedHashMap<>();
            catMap.put("kind", cat.kind());
            catMap.put("detail", cat.detail());
            catMap.put("total_matched", cat.totalMatched());
            catMap.put("offset", cat.offset());
            catMap.put("limit", cat.limit());
            catMap.put("has_more", cat.hasMore());
            catMap.put("entries", cat.entries());
            out.put("catalog", catMap);
        }

        if ("memory".equals(scope)) {
            String ownerUuidStr = ownerRegistry.getOwnerUuid() != null ? ownerRegistry.getOwnerUuid().toString() : null;
            int limit = args.has("limit") && !args.get("limit").isJsonNull()
                ? args.get("limit").getAsInt() : EnvironmentMemory.DEFAULT_QUERY_LIMIT;
            EnvironmentMemory.QueryResult memRes = environmentMemory.query(requestedDim, ownerUuidStr, itemFilter, limit);
            List<Map<String, Object>> memEntries = new ArrayList<>(memRes.entries().size());
            for (var e : memRes.entries()) {
                List<Map<String, Object>> clues = new ArrayList<>(e.itemClues().size());
                for (var cl : e.itemClues()) {
                    clues.add(Map.of("item_id", cl.itemId(), "count", cl.count(), "slot", cl.slot()));
                }
                Map<String, Object> em = new LinkedHashMap<>();
                em.put("dimension", e.dimensionId());
                em.put("owner_uuid", e.ownerUuid());
                em.put("pos", posToMap(e.pos()));
                em.put("block_id", e.blockId());
                em.put("item_clues", clues);
                em.put("observed_at_tick", e.observedAtTick());
                em.put("source", e.source());
                em.put("is_live_stock", false);
                memEntries.add(em);
            }
            Map<String, Object> memMap = new LinkedHashMap<>();
            memMap.put("is_live_stock", false);
            memMap.put("source", memRes.source());
            memMap.put("entries", memEntries);
            out.put("memory", memMap);
        }

        if ("actions".equals(scope)) {
            out.put("actions", ActionRegistry.describeActions(optString(args, "query")));
        }

        return out;
    }

    private Map<String, Object> handlePlanSubmit(JsonObject args) {
        ownerRegistry.reload();
        if (!ownerRegistry.isBound()) {
            return error("OWNER_NOT_BOUND", "Local owner binding required before submitting plan");
        }
        String requestId = args.has("request_id") && !args.get("request_id").isJsonNull()
            ? args.get("request_id").getAsString() : null;
        String goal = args.has("goal") && !args.get("goal").isJsonNull()
            ? args.get("goal").getAsString() : "";
        String priority = args.has("priority") && !args.get("priority").isJsonNull()
            ? args.get("priority").getAsString() : "normal";
        PlanBudgetDto budget = parseBudget(args.has("budget") && args.get("budget").isJsonObject()
            ? args.getAsJsonObject("budget") : null);
        List<PlanStepDto> steps = parseSteps(args.has("steps") && args.get("steps").isJsonArray()
            ? args.getAsJsonArray("steps") : null);

        CompanionPlayer companion = companionLifecycle.getCompanion();
        ServerLevel compLevel = companion != null ? companion.serverLevel() : server.overworld();
        ActionControl.SubmitOutcome res = actionControl.submitPlan(
            worldId, requestId, goal, budget, steps, companionLifecycle.isPresent(), priority, companion, compLevel
        );
        if (!res.ok()) {
            return error(res.errorCode(), res.message());
        }
        if (!res.deduplicated()) {
            totalModelWakeups.incrementAndGet();
        }
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("ok", true);
        out.put("job_id", res.jobId());
        out.put("request_id", res.requestId());
        out.put("deduplicated", res.deduplicated());
        out.put("plan_rev", res.planRev());
        out.put("status", res.status().wire());
        if (res.queuedReason() != null) {
            out.put("queued_reason", res.queuedReason());
            if (!res.blockingOps().isEmpty()) {
                out.put("blocking_ops", res.blockingOps());
            }
            if (res.nextAction() != null) {
                out.put("next_action", res.nextAction());
            }
        }
        return out;
    }

    @Nullable
    private Map<String, Object> handlePlanQueryOffThread(JsonObject args) {
        String jobId = args != null && args.has("job_id") && !args.get("job_id").isJsonNull() ? args.get("job_id").getAsString() : null;
        String reqId = args != null && args.has("request_id") && !args.get("request_id").isJsonNull() ? args.get("request_id").getAsString() : null;
        ActionControl.JobQuerySnapshot snap = actionControl.queryJobOffThread(jobId, reqId);
        if (snap == null) {
            return null;
        }
        return formatPlanQuerySnapshot(snap, args);
    }

    private Map<String, Object> handlePlanQuery(JsonObject args) {
        String jobId = args.has("job_id") && !args.get("job_id").isJsonNull() ? args.get("job_id").getAsString() : null;
        String reqId = args.has("request_id") && !args.get("request_id").isJsonNull() ? args.get("request_id").getAsString() : null;
        ActionControl.JobQuerySnapshot snap = actionControl.queryJob(jobId, reqId);
        if (snap == null) {
            return error("JOB_NOT_FOUND", "Plan not found");
        }
        return formatPlanQuerySnapshot(snap, args);
    }

    private Map<String, Object> formatPlanQuerySnapshot(ActionControl.JobQuerySnapshot snap, @Nullable JsonObject args) {
        String detail = optString(args, "detail");
        if (detail != null && !detail.isBlank()) {
            String mode = detail.trim().toLowerCase(Locale.ROOT);
            if ("summary".equals(mode)) {
                long receiptVersion = receiptVersionTracker.versionFor(snap.jobId(), snap.receipt());
                return buildPlanQuerySummary(snap, receiptVersion);
            }
            if (!"full".equals(mode)) {
                return error("INVALID_PARAMS", "Invalid plan_query detail '" + detail + "'; expected 'summary' or 'full'");
            }
        }
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("ok", true);
        out.put("job_id", snap.jobId());
        out.put("request_id", snap.requestId());
        out.put("world_id", snap.worldId());
        out.put("plan_rev", snap.planRev());
        out.put("status", snap.status().wire());
        out.put("pause_reason", snap.pauseReason() == null ? null : snap.pauseReason().wire());
        if (snap.queuedReason() != null) {
            out.put("queued_reason", snap.queuedReason());
            if (!snap.blockingOps().isEmpty()) {
                out.put("blocking_ops", snap.blockingOps());
            }
            if (snap.nextAction() != null) {
                out.put("next_action", snap.nextAction());
            }
        }
        out.put("detail", snap.detail());
        out.put("receipt", receiptToMap(snap.receipt()));
        out.put("decision_trace", decisionTraceToMap(snap.decisionTrace()));
        out.put("metrics", Map.of(
            "model_wakeups", snap.metrics().modelWakeups(),
            "mcp_roundtrips", snap.metrics().mcpRoundtrips(),
            "task_duration_ms", snap.metrics().taskDurationMs(),
            "token_input", snap.metrics().tokenInput(),
            "token_output", snap.metrics().tokenOutput()
        ));
        return out;
    }

    public static final int MAX_SUMMARY_BLOCKING_OPS = 4;

    public static final class ReceiptVersionTracker {
        private static final int MAX_JOBS = 256;
        private record Entry(String fingerprint, long version) {}
        private final Map<String, Entry> byJob = new LinkedHashMap<>(32, 0.75f, true) {
            @Override
            protected boolean removeEldestEntry(Map.Entry<String, Entry> eldest) {
                return size() > MAX_JOBS;
            }
        };

        public synchronized long versionFor(String jobId, @Nullable JobReceiptView receipt) {
            JobReceiptView r = receipt == null ? JobReceiptView.empty() : receipt;
            String fp = fingerprintReceipt(r);
            Entry prev = byJob.get(jobId);
            if (prev == null) {
                long init = r.operations().size();
                byJob.put(jobId, new Entry(fp, init));
                return init;
            }
            if (prev.fingerprint().equals(fp)) {
                return prev.version();
            }
            long next = Math.max(prev.version() + 1L, r.operations().size());
            byJob.put(jobId, new Entry(fp, next));
            return next;
        }
    }

    public static Map<String, Object> buildPlanQuerySummary(ActionControl.JobQuerySnapshot snap, long receiptVersion) {
        JobReceiptView r = snap.receipt() == null ? JobReceiptView.empty() : snap.receipt();
        List<OperationReceiptView> ops = r.operations();
        int confirmed = 0;
        List<OperationReceiptView> unresolved = new ArrayList<>();
        for (OperationReceiptView op : ops) {
            if (op.effects() == io.github.zhangshaozaici.geminiovo.model.ReceiptModels.EffectsState.CONFIRMED) {
                confirmed++;
            }
            if (op.effects() == io.github.zhangshaozaici.geminiovo.model.ReceiptModels.EffectsState.UNKNOWN
                || op.pendingUnknownCount() > 0) {
                unresolved.add(op);
            }
        }
        int blockingLimit = Math.min(MAX_SUMMARY_BLOCKING_OPS, unresolved.size());
        List<Map<String, Object>> blockingOps = new ArrayList<>(blockingLimit);
        for (int i = 0; i < blockingLimit; i++) {
            OperationReceiptView op = unresolved.get(i);
            Map<String, Object> bm = new LinkedHashMap<>();
            bm.put("op_id", op.opId());
            bm.put("kind", op.kind());
            bm.put("effects", op.effects().wire());
            String reason = (op.detail() != null && !op.detail().isBlank())
                ? (op.detail().length() > 64 ? op.detail().substring(0, 64) : op.detail())
                : op.evidenceSource().wire();
            bm.put("reason", reason);
            blockingOps.add(bm);
        }
        OperationReceiptView keyOp = !unresolved.isEmpty()
            ? unresolved.get(unresolved.size() - 1)
            : (ops.isEmpty() ? null : ops.get(ops.size() - 1));
        Map<String, Object> recentOp = null;
        if (keyOp != null) {
            recentOp = new LinkedHashMap<>();
            recentOp.put("op_id", keyOp.opId());
            recentOp.put("kind", keyOp.kind());
            recentOp.put("effects", keyOp.effects().wire());
            if (keyOp.lateEvidenceApplied()) {
                recentOp.put("late_evidence", true);
            }
        }
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("ok", true);
        out.put("detail_mode", "summary");
        out.put("job_id", snap.jobId());
        out.put("plan_rev", snap.planRev());
        out.put("status", snap.status().wire());
        out.put("pause_reason", snap.pauseReason() == null ? null : snap.pauseReason().wire());
        if (snap.queuedReason() != null) {
            out.put("queued_reason", snap.queuedReason());
            if (!snap.blockingOps().isEmpty()) {
                out.put("queued_blocking_ops", snap.blockingOps());
            }
        }
        out.put("receipt_version", receiptVersion);
        out.put("progress", Map.of("confirmed", confirmed, "total", ops.size()));
        out.put("unresolved_count", unresolved.size());
        out.put("blocking_ops", blockingOps);
        out.put("more_blocking", unresolved.size() > MAX_SUMMARY_BLOCKING_OPS);
        out.put("recent_op", recentOp);
        out.put("next_action", deriveSummaryNextAction(snap, !unresolved.isEmpty()));
        return out;
    }

    private static String deriveSummaryNextAction(ActionControl.JobQuerySnapshot snap, boolean hasUnresolved) {
        return switch (snap.status()) {
            case STOPPED -> "await_owner_resume";
            case COMPLETED -> "report_result";
            case FAILED, INVALIDATED -> "inspect_error";
            case BLOCKED -> "resolve_blocker";
            case QUEUED -> snap.nextAction() != null ? snap.nextAction() : "wait_for_turn";
            case WAITING -> "wait_for_event";
            case RUNNING -> hasUnresolved ? "wait_for_evidence" : "continue_monitoring";
            case PAUSED -> {
                if (snap.pauseReason() == null) {
                    yield hasUnresolved ? "wait_for_evidence" : "review_pause_reason";
                }
                yield switch (snap.pauseReason()) {
                    case UNKNOWN_EFFECTS, DELIVERY_UNCONFIRMED -> "wait_for_evidence";
                    case PROTECTION_DENIED -> "ask_owner_or_skip";
                    case INSUFFICIENT_STOCK -> "gather_or_adjust";
                    default -> hasUnresolved ? "wait_for_evidence" : "review_pause_reason";
                };
            }
        };
    }

    private static String fingerprintReceipt(JobReceiptView r) {
        StringBuilder sb = new StringBuilder(256);
        appendField(sb, r.effects().wire());
        appendField(sb, r.evidenceSource().wire());
        sb.append(r.takenCount()).append(',').append(r.putCount()).append(',').append(r.droppedCount()).append(',')
            .append(r.deliveredCount()).append(',').append(r.pendingUnknownCount()).append(',').append(r.deficitCount())
            .append(',').append(r.operations().size()).append(';');
        for (OperationReceiptView op : r.operations()) {
            appendField(sb, op.opId());
            appendField(sb, op.stepId());
            appendField(sb, op.kind());
            appendField(sb, op.itemId());
            sb.append(op.requestedCount()).append(',').append(op.takenCount()).append(',').append(op.putCount()).append(',')
                .append(op.droppedCount()).append(',').append(op.deliveredCount()).append(',')
                .append(op.pendingUnknownCount()).append(',').append(op.deficitCount()).append(',');
            appendField(sb, op.effects().wire());
            appendField(sb, op.evidenceSource().wire());
            sb.append(op.lateEvidenceApplied() ? '1' : '0').append(',')
                .append(op.issuedAtTick()).append(',').append(op.settledAtTick()).append(',');
            appendField(sb, op.detail());
        }
        try {
            byte[] digest = MessageDigest.getInstance("SHA-256")
                .digest(sb.toString().getBytes(StandardCharsets.UTF_8));
            StringBuilder hex = new StringBuilder(digest.length * 2);
            for (byte b : digest) {
                hex.append(Character.forDigit((b >>> 4) & 0xF, 16));
                hex.append(Character.forDigit(b & 0xF, 16));
            }
            return hex.toString();
        } catch (NoSuchAlgorithmException e) {
            throw new IllegalStateException("SHA-256 unavailable", e);
        }
    }

    private static void appendField(StringBuilder sb, @Nullable String value) {
        if (value == null) {
            sb.append("-1:");
            return;
        }
        sb.append(value.length()).append(':').append(value).append('|');
    }

    private Map<String, Object> handlePlanModify(JsonObject args) {
        if (!args.has("job_id") || !args.has("expected_rev") || !args.has("tail_steps")) {
            return error("INVALID_PARAMS", "plan_modify requires job_id, expected_rev, tail_steps");
        }
        String jobId = args.get("job_id").getAsString();
        int expectedRev = args.get("expected_rev").getAsInt();
        List<PlanStepDto> tail = parseSteps(args.getAsJsonArray("tail_steps"));

        CompanionPlayer companion = companionLifecycle.getCompanion();
        ServerLevel compLevel = companion != null ? companion.serverLevel() : server.overworld();
        ActionControl.ModifyOutcome res = actionControl.modifyPlan(jobId, expectedRev, tail, compLevel, companion);
        if (!res.ok()) {
            return error(res.errorCode(), res.message());
        }
        totalModelWakeups.incrementAndGet();
        return Map.of(
            "ok", true,
            "job_id", res.jobId(),
            "plan_rev", res.planRev(),
            "preserved_completed_steps", res.preservedCompletedSteps()
        );
    }

    private Map<String, Object> handleStop(JsonObject args) {
        invokeStopSpeechCallback();
        String reason = args.has("reason") && !args.get("reason").isJsonNull() ? args.get("reason").getAsString() : "mcp_stop";
        CompanionPlayer comp = companionLifecycle.getCompanion();
        ActionControl.StopOutcome res = actionControl.triggerStop(reason, serverTickCount, comp);
        if (comp != null && !comp.isRemoved()) {
            selfRescueController.tick(comp.serverLevel(), comp, accessPolicy, true, serverTickCount);
            lastRescueKind = SelfRescueController.RescueKind.YIELDED_STOPPED;
        }
        publishStatusSnapshot();
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("ok", true);
        out.put("stopped", res.stopped());
        out.put("stop_tick", res.stopTick());
        out.put("stop_latency_ms", res.stopLatencyMs());
        out.put("invalidated_job_id", res.invalidatedJobId());
        out.put("in_flight_operations", res.inFlightOperations());
        return out;
    }

    private Map<String, Object> handleResume(JsonObject args) {
        boolean ownerConfirmed = args.has("owner_confirmed") && !args.get("owner_confirmed").isJsonNull()
            && args.get("owner_confirmed").getAsBoolean();
        String source = args.has("confirmation_source") && !args.get("confirmation_source").isJsonNull()
            ? args.get("confirmation_source").getAsString() : "";
        ActionControl.ResumeOutcome res = actionControl.triggerResume(ownerConfirmed, source);
        if (!res.ok()) {
            return error(res.errorCode(), res.message());
        }
        return Map.of("ok", true, "stopped", res.stopped());
    }

    private Map<String, Object> handleGetEvents(JsonObject args) {
        long after = args.has("after") && !args.get("after").isJsonNull() ? args.get("after").getAsLong() : 0L;
        double waitS = args.has("wait_s") && !args.get("wait_s").isJsonNull() ? args.get("wait_s").getAsDouble() : 0.0;
        String waitMode = args.has("wait_mode") && !args.get("wait_mode").isJsonNull()
            ? args.get("wait_mode").getAsString() : "immediate";
        boolean summary = args.has("summary") && !args.get("summary").isJsonNull()
            && args.get("summary").getAsBoolean();
        boolean fullState = args.has("full_state") && !args.get("full_state").isJsonNull()
            && args.get("full_state").getAsBoolean();

        EventCursor.PollResult poll = eventCursor.poll(after, waitS, waitMode, summary);
        if ("attention".equalsIgnoreCase(waitMode) && !poll.events().isEmpty()) {
            totalModelWakeups.incrementAndGet();
        }
        return formatPollResult(poll, fullState && !poll.longPollBusy());
    }

    private Map<String, Object> formatPollResult(EventCursor.PollResult poll, boolean includeFullState) {
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("ok", true);
        out.put("cursor", poll.cursor());
        out.put("events", poll.events());
        if (poll.resyncRequired()) {
            out.put("resync_required", true);
            out.put("earliest_seq", poll.earliestSeq());
        }
        if (poll.longPollBusy()) {
            out.put("long_poll_busy", true);
            out.put("retry_after_ms", poll.retryAfterMs());
        }
        if (includeFullState) {
            out.put("state", runOnServerThread(() -> handleCompanionStatus(new JsonObject())));
        }
        return out;
    }

    private Map<String, Object> handleSay(JsonObject args) {
        if (!args.has("text") || args.get("text").isJsonNull()) {
            return error("INVALID_PARAMS", "say requires text");
        }
        String text = args.get("text").getAsString();
        String name = companionLifecycle.getCompanionName();
        server.getPlayerList().broadcastSystemMessage(Component.literal("<" + name + "> " + text), false);
        String emotion = optString(args, "emotion");
        double intensity = (args.has("intensity") && !args.get("intensity").isJsonNull())
            ? Math.max(0.0, Math.min(1.0, args.get("intensity").getAsDouble())) : 1.0;
        Consumer<ActionExecutor.SpeakEvent> listener = this.speakListener;
        if (listener != null && !text.isBlank()) {
            try {
                listener.accept(new ActionExecutor.SpeakEvent(text, emotion, intensity));
            } catch (Exception ignored) {
            }
        }
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("ok", true);
        out.put("sent_at_tick", serverTickCount);
        out.put("text", text);
        if (emotion != null) {
            out.put("emotion", emotion);
        }
        if (args.has("intensity") && !args.get("intensity").isJsonNull()) {
            out.put("intensity", intensity);
        }
        if (args.has("reply_to") && !args.get("reply_to").isJsonNull()) {
            out.put("reply_to", args.get("reply_to").getAsLong());
        }
        return out;
    }

    @Nullable
    private ServerLevel resolveLevel(@Nullable String dimensionId, @Nullable CompanionPlayer comp) {
        if (dimensionId == null || dimensionId.isBlank()) {
            return (comp != null && !comp.isRemoved()) ? comp.serverLevel() : server.overworld();
        }
        ResourceLocation rl = ResourceLocation.tryParse(dimensionId.trim());
        if (rl == null) {
            return null;
        }
        return server.getLevel(ResourceKey.create(Registries.DIMENSION, rl));
    }

    private Map<String, Object> handleProtection(JsonObject args) {
        String action = args.has("action") && !args.get("action").isJsonNull()
            ? args.get("action").getAsString().toLowerCase(Locale.ROOT) : "list";
        CompanionPlayer comp = companionLifecycle.getCompanion();
        String requestedDim = args.has("dimension") && !args.get("dimension").isJsonNull()
            ? args.get("dimension").getAsString() : null;
        ServerLevel dimLevel = resolveLevel(requestedDim, comp);
        if (requestedDim != null && !requestedDim.isBlank() && dimLevel == null) {
            return error("INVALID_PARAMS", "Unknown dimension: " + requestedDim);
        }
        String dimId = dimLevel != null
            ? dimLevel.dimension().location().toString()
            : AccessPolicy.normalizeDimension(requestedDim);

        boolean mutated = false;
        switch (action) {
            case "list" -> { /* read-only */ }
            case "set_private_chest" -> {
                if (!args.has("pos") || !args.get("pos").isJsonObject()) {
                    return error("INVALID_PARAMS", "set_private_chest requires pos");
                }
                BlockPosDto pos = parsePos(args.getAsJsonObject("pos"));
                List<BlockPosDto> cluster = dimLevel != null ? accessPolicy.resolveChestCluster(dimLevel, pos) : List.of(pos);
                accessPolicy.setPrivateChest(dimId, pos);
                observationStore.removeContainers(dimId, cluster);
                environmentMemory.removeCluster(dimId, cluster);
                companionStore.syncProtectionsFrom(accessPolicy);
                mutated = true;
                eventCursor.publish("protection_changed", serverTickCount,
                    Map.of("action", action, "dimension", dimId, "pos", posToMap(pos)));
            }
            case "remove_private_chest" -> {
                if (!args.has("pos") || !args.get("pos").isJsonObject()) {
                    return error("INVALID_PARAMS", "remove_private_chest requires pos");
                }
                BlockPosDto pos = parsePos(args.getAsJsonObject("pos"));
                if (dimLevel != null) {
                    accessPolicy.removePrivateChest(dimLevel, pos);
                } else {
                    accessPolicy.removePrivateChest(dimId, pos);
                }
                companionStore.syncProtectionsFrom(accessPolicy);
                mutated = true;
                eventCursor.publish("protection_changed", serverTickCount,
                    Map.of("action", action, "dimension", dimId, "pos", posToMap(pos)));
            }
            case "set_zone" -> {
                if (!args.has("name") || !args.has("min") || !args.has("max")) {
                    return error("INVALID_PARAMS", "set_zone requires name, min, max");
                }
                String name = args.get("name").getAsString();
                BlockPosDto min = parsePos(args.getAsJsonObject("min"));
                BlockPosDto max = parsePos(args.getAsJsonObject("max"));
                accessPolicy.setZone(name, dimId, min, max);
                companionStore.syncProtectionsFrom(accessPolicy);
                mutated = true;
                eventCursor.publish("protection_changed", serverTickCount,
                    Map.of("action", action, "dimension", dimId, "name", name));
            }
            case "remove_zone" -> {
                if (!args.has("name")) {
                    return error("INVALID_PARAMS", "remove_zone requires name");
                }
                String name = args.get("name").getAsString();
                accessPolicy.removeZone(name);
                companionStore.syncProtectionsFrom(accessPolicy);
                mutated = true;
                eventCursor.publish("protection_changed", serverTickCount, Map.of("action", action, "name", name));
            }
            default -> {
                return error("INVALID_PARAMS", "Unknown protection action: " + action);
            }
        }
        if (mutated && !companionStore.isWriteBlockedByUnknownSchema()) {
            companionStore.setEnvironmentMemories(environmentMemory.exportRecords());
            companionStore.setDirty();
        }

        List<Map<String, Object>> chests = new ArrayList<>();
        for (AccessPolicy.DimensionPos dp : accessPolicy.listPrivateChestsWithDimension()) {
            chests.add(Map.of("dimension", dp.dimensionId(), "pos", posToMap(dp.pos())));
        }
        List<Map<String, Object>> zones = new ArrayList<>();
        for (var z : accessPolicy.listZones()) {
            zones.add(Map.of(
                "name", z.name(),
                "dimension", z.dimensionId(),
                "min", posToMap(z.min()),
                "max", posToMap(z.max())
            ));
        }
        return Map.of("ok", true, "private_chests", chests, "zones", zones);
    }

    // --- Metrics & Endpoint Discovery File ---

    private Map<String, Object> buildMetricsMap() {
        double median = 0.0;
        double p95 = 0.0;
        double maxStall;
        synchronized (tickSamplesMs) {
            maxStall = maxMainThreadStallMs;
            if (tickSampleCount > 0) {
                double[] copy = Arrays.copyOf(tickSamplesMs, tickSampleCount);
                Arrays.sort(copy);
                median = copy[copy.length / 2];
                int idx95 = Math.min(copy.length - 1, (int) Math.ceil(copy.length * 0.95) - 1);
                p95 = Math.max(median, copy[idx95]);
            }
        }
        Runtime rt = Runtime.getRuntime();
        double memUsedMb = (rt.totalMemory() - rt.freeMemory()) / (1024.0 * 1024.0);
        int loadedChunks = server.overworld().getChunkSource().getLoadedChunksCount();

        Map<String, Object> m = new LinkedHashMap<>();
        m.put("tick_median_ms", round3(median));
        m.put("tick_p95_ms", round3(p95));
        m.put("max_main_thread_stall_ms", round3(maxStall));
        m.put("stop_latency_ms", round3(actionControl.getLastStopLatencyMs()));
        m.put("stop_latency_ticks", actionControl.getLastStopLatencyTicks());
        m.put("memory_used_mb", round3(memUsedMb));
        m.put("loaded_chunks_count", Math.max(0, loadedChunks));
        m.put("model_wakeups", totalModelWakeups.get());
        m.put("mcp_roundtrips", totalMcpRoundtrips.get());
        m.put("task_duration_ms", actionControl.getLastOrActiveTaskDurationMs());
        m.put("last_tick_intent_owner", lastTickIntentOwner.name().toLowerCase(Locale.ROOT));
        m.put("physics_advance_count", physicsAdvanceCount.get());
        m.put("token_input", "unmeasured");
        m.put("token_output", "unmeasured");
        return m;
    }

    private void writeRuntimeEndpointFile() throws IOException {
        Map<String, Object> ep = new LinkedHashMap<>();
        ep.put("host", "127.0.0.1");
        ep.put("port", mcpEndpoint.getPort());
        ep.put("url", mcpEndpoint.getUrl());
        ep.put("token", mcpEndpoint.getToken());
        ep.put("instance_id", mcpEndpoint.getInstanceId());
        ep.put("world_id", worldId);
        ep.put("world_name", worldName);
        ep.put("started_at", startedAt);
        ep.put("mod_version", MOD_VERSION);
        ep.put("forge_version", ForgeVersion.getVersion());
        ep.put("kotlin_version", KOTLIN_VERSION);

        Path target = homePaths.runtimeEndpointFile();
        Path tmp = target.resolveSibling("runtime-endpoint.json.tmp");
        Files.writeString(tmp, PRETTY_GSON.toJson(ep) + "\n", StandardCharsets.UTF_8);
        try {
            Files.move(tmp, target, StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE);
        } catch (IOException e) {
            Files.move(tmp, target, StandardCopyOption.REPLACE_EXISTING);
        }
    }

    private void deleteRuntimeEndpointFile() {
        try {
            Files.deleteIfExists(homePaths.runtimeEndpointFile());
        } catch (IOException ignored) {
        }
    }

    // --- Serialization helpers ---

    private static PlanBudgetDto parseBudget(@Nullable JsonObject obj) {
        PlanBudgetDto def = PlanBudgetDto.defaults();
        if (obj == null) return def;
        int maxSteps = obj.has("max_steps") ? obj.get("max_steps").getAsInt() : def.maxSteps();
        int maxTicks = obj.has("max_ticks") ? obj.get("max_ticks").getAsInt() : def.maxTicks();
        int maxLoops = obj.has("max_loops") ? obj.get("max_loops").getAsInt() : def.maxLoops();
        int breakBudget = obj.has("break_budget") ? obj.get("break_budget").getAsInt() : def.breakBudget();
        int placeBudget = obj.has("place_budget") ? obj.get("place_budget").getAsInt() : def.placeBudget();
        return new PlanBudgetDto(maxSteps, maxTicks, maxLoops, breakBudget, placeBudget);
    }

    private static List<PlanStepDto> parseSteps(@Nullable JsonArray arr) {
        if (arr == null) return List.of();
        List<PlanStepDto> steps = new ArrayList<>(arr.size());
        int idx = 0;
        for (JsonElement el : arr) {
            if (!el.isJsonObject()) continue;
            JsonObject o = el.getAsJsonObject();
            String id = o.has("id") && !o.get("id").isJsonNull() ? o.get("id").getAsString() : ("step_" + idx);
            String type = o.has("type") && !o.get("type").isJsonNull() ? o.get("type").getAsString() : "";

            BlockPosDto targetPos = null;
            if (o.has("pos") && o.get("pos").isJsonObject()) {
                targetPos = parsePos(o.getAsJsonObject("pos"));
            } else if (o.has("target") && o.get("target").isJsonObject()) {
                targetPos = parsePos(o.getAsJsonObject("target"));
            } else if (o.has("origin") && o.get("origin").isJsonObject()) {
                targetPos = parsePos(o.getAsJsonObject("origin"));
            }

            Double range = o.has("range") && !o.get("range").isJsonNull() ? o.get("range").getAsDouble() : null;
            Boolean sprint = o.has("sprint") && !o.get("sprint").isJsonNull() ? o.get("sprint").getAsBoolean() : null;
            String direction = o.has("direction") && !o.get("direction").isJsonNull() ? o.get("direction").getAsString() : null;
            String itemId = o.has("item_id") && !o.get("item_id").isJsonNull() ? o.get("item_id").getAsString() : null;
            Integer count = o.has("count") && !o.get("count").isJsonNull() ? o.get("count").getAsInt() : null;
            Boolean allowPartial = o.has("allow_partial") && !o.get("allow_partial").isJsonNull() ? o.get("allow_partial").getAsBoolean() : null;
            Integer maxWaitTicks = o.has("max_wait_ticks") && !o.get("max_wait_ticks").isJsonNull() ? o.get("max_wait_ticks").getAsInt() : null;
            Integer ticks = o.has("ticks") && !o.get("ticks").isJsonNull() ? o.get("ticks").getAsInt() : null;
            String text = o.has("text") && !o.get("text").isJsonNull() ? o.get("text").getAsString() : null;
            Long replyTo = o.has("reply_to") && !o.get("reply_to").isJsonNull() ? o.get("reply_to").getAsLong() : null;
            String condition = o.has("condition") && !o.get("condition").isJsonNull() ? o.get("condition").getAsString() : null;
            List<PlanStepDto> thenSteps = o.has("then_steps") && o.get("then_steps").isJsonArray()
                ? parseSteps(o.getAsJsonArray("then_steps")) : List.of();
            List<PlanStepDto> elseSteps = o.has("else_steps") && o.get("else_steps").isJsonArray()
                ? parseSteps(o.getAsJsonArray("else_steps")) : List.of();
            List<PlanStepDto> bodySteps = o.has("body_steps") && o.get("body_steps").isJsonArray()
                ? parseSteps(o.getAsJsonArray("body_steps")) : List.of();
            Integer maxIterations = o.has("max_iterations") && !o.get("max_iterations").isJsonNull()
                ? o.get("max_iterations").getAsInt() : null;
            Integer slotIndex = o.has("slot_index") && !o.get("slot_index").isJsonNull()
                ? o.get("slot_index").getAsInt() : null;
            Integer button = o.has("button") && !o.get("button").isJsonNull()
                ? o.get("button").getAsInt() : null;
            String clickType = o.has("click_type") && !o.get("click_type").isJsonNull()
                ? o.get("click_type").getAsString() : null;
            Long expectedMenuGen = o.has("expected_menu_gen") && !o.get("expected_menu_gen").isJsonNull()
                ? o.get("expected_menu_gen").getAsLong() : null;
            String face = o.has("face") && !o.get("face").isJsonNull()
                ? o.get("face").getAsString() : null;
            Integer hotbarSlot = o.has("hotbar_slot") && !o.get("hotbar_slot").isJsonNull()
                ? o.get("hotbar_slot").getAsInt() : null;
            String hand = o.has("hand") && !o.get("hand").isJsonNull()
                ? o.get("hand").getAsString() : null;
            String itemTag = o.has("item_tag") && !o.get("item_tag").isJsonNull()
                ? o.get("item_tag").getAsString() : null;
            String shortagePolicy = o.has("shortage_policy") && !o.get("shortage_policy").isJsonNull()
                ? o.get("shortage_policy").getAsString() : null;
            Boolean sourceRestricted = o.has("source_restricted") && !o.get("source_restricted").isJsonNull()
                ? o.get("source_restricted").getAsBoolean() : null;
            Boolean confirmAmbiguous = o.has("confirm_ambiguous") && !o.get("confirm_ambiguous").isJsonNull()
                ? o.get("confirm_ambiguous").getAsBoolean() : null;
            String dimensionId = o.has("dimension") && !o.get("dimension").isJsonNull()
                ? o.get("dimension").getAsString()
                : (o.has("dimension_id") && !o.get("dimension_id").isJsonNull()
                    ? o.get("dimension_id").getAsString() : null);
            String recipeId = optStringPair(o, "recipe_id", "recipeId");
            String fuelItemId = optStringPair(o, "fuel_item_id", "fuelItemId");
            String entityUuid = optStringPair(o, "entity_uuid", "entityUuid");
            String entityType = optStringPair(o, "entity_type", "entityType");
            Integer useTicks = optIntPair(o, "use_ticks", "useTicks");
            String wakeOn = optStringPair(o, "wake_on", "wakeOn");
            String fromStepRef = optStringPair(o, "from_step_ref", "fromStepRef");
            Boolean allowClear = optBoolPair(o, "allow_clear", "allowClear");
            String menuOrigin = optStringPair(o, "menu_origin", "menuOrigin");
            String selfViewId = optStringPair(o, "self_view_id", "selfViewId");
            Integer radius = optIntPair(o, "radius", "radius");
            List<String> blockIds = optStringListPair(o, "block_ids", "blockIds");
            String order = optStringPair(o, "order", "order");
            Integer maxBlocks = optIntPair(o, "max_blocks", "maxBlocks");
            Boolean autoApproach = optBoolPair(o, "auto_approach", "autoApproach");
            Boolean autoEquip = optBoolPair(o, "auto_equip", "autoEquip");
            Boolean skipIfAir = optBoolPair(o, "skip_if_air", "skipIfAir");
            String onFail = optStringPair(o, "on_fail", "onFail");
            Map<String, Object> rawExtras = new LinkedHashMap<>();
            String emotion = optString(o, "emotion");
            if (emotion != null && !emotion.isBlank()) {
                rawExtras.put("emotion", emotion.trim());
            }
            if (o.has("intensity") && !o.get("intensity").isJsonNull() && o.get("intensity").isJsonPrimitive() && o.get("intensity").getAsJsonPrimitive().isNumber()) {
                rawExtras.put("intensity", o.get("intensity").getAsDouble());
            }
            String slot = optString(o, "slot");
            if (slot != null && !slot.isBlank()) {
                rawExtras.put("slot", slot.trim().toLowerCase(Locale.ROOT));
            }
            steps.add(new PlanStepDto(
                id, type, targetPos, range, sprint, direction, itemId, count,
                allowPartial, maxWaitTicks, ticks, text, replyTo, condition,
                thenSteps, elseSteps, bodySteps, maxIterations, rawExtras.isEmpty() ? Map.of() : rawExtras,
                slotIndex, button, clickType, expectedMenuGen, face, hotbarSlot,
                hand, itemTag, shortagePolicy, sourceRestricted, confirmAmbiguous, dimensionId,
                recipeId, fuelItemId, entityUuid, entityType, useTicks, wakeOn,
                fromStepRef, allowClear, menuOrigin, selfViewId,
                radius, blockIds, order, maxBlocks, autoApproach, autoEquip, skipIfAir, onFail
            ));
            idx++;
        }
        return steps;
    }

    private static List<String> optStringListPair(JsonObject obj, String snake, String camel) {
        JsonElement el = null;
        if (obj.has(snake) && !obj.get(snake).isJsonNull()) {
            el = obj.get(snake);
        } else if (obj.has(camel) && !obj.get(camel).isJsonNull()) {
            el = obj.get(camel);
        }
        if (el == null || !el.isJsonArray()) {
            return List.of();
        }
        JsonArray list = el.getAsJsonArray();
        List<String> out = new ArrayList<>(list.size());
        for (JsonElement item : list) {
            if (item != null && item.isJsonPrimitive() && item.getAsJsonPrimitive().isString()) {
                out.add(item.getAsString());
            } else {
                // Keep non-string entries invalid instead of silently dropping them.
                out.add("");
            }
        }
        return List.copyOf(out);
    }

    private static BlockPosDto parsePos(JsonObject obj) {
        return new BlockPosDto(
            obj.get("x").getAsInt(),
            obj.get("y").getAsInt(),
            obj.get("z").getAsInt()
        );
    }

    private static Map<String, Object> posToMap(BlockPosDto p) {
        return Map.of("x", p.x(), "y", p.y(), "z", p.z());
    }

    private static Map<String, Object> entityToMap(WorldObservation.WorldEntityEntry e) {
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("uuid", e.uuid());
        m.put("type", e.type());
        m.put("name", e.name());
        m.put("pos", Map.of("x", e.x(), "y", e.y(), "z", e.z()));
        m.put("is_bound_owner", e.isBoundOwner());
        if (e.itemId() != null) {
            m.put("item_id", e.itemId());
            m.put("count", e.count());
        }
        return m;
    }

    private void reconcileObservedRegion(
        ServerLevel level,
        String dimId,
        BlockPosDto center,
        int hRadius,
        int vRadius,
        @Nullable List<BlockPosDto> extraPositions
    ) {
        Set<BlockPosDto> observed = new HashSet<>();
        if (extraPositions != null) {
            for (BlockPosDto p : extraPositions) {
                if (p != null && level.hasChunkAt(p.toBlockPos())) {
                    observed.add(p);
                }
            }
        }
        String normDim = AccessPolicy.normalizeDimension(dimId);
        for (CompanionStore.UnresolvedOpRecord rec : operationJournal.exportLiveBlockedUnresolvedRecords()) {
            if (rec.dimensionId() != null && !AccessPolicy.normalizeDimension(rec.dimensionId()).equals(normDim)) {
                continue;
            }
            if (rec.containerPos() != null
                && isWithinScanBox(center, rec.containerPos(), hRadius, vRadius)
                && level.hasChunkAt(rec.containerPos().toBlockPos())) {
                observed.add(rec.containerPos());
            }
            for (BlockPosDto cp : rec.clusterPositions()) {
                if (cp != null
                    && isWithinScanBox(center, cp, hRadius, vRadius)
                    && level.hasChunkAt(cp.toBlockPos())) {
                    observed.add(cp);
                }
            }
        }
        if (!observed.isEmpty()) {
            operationJournal.reconcileLiveAtPositions(normDim, observed, serverTickCount);
        }
    }

    private static boolean isWithinScanBox(BlockPosDto center, BlockPosDto pos, int hRadius, int vRadius) {
        return Math.abs(pos.x() - center.x()) <= hRadius
            && Math.abs(pos.z() - center.z()) <= hRadius
            && Math.abs(pos.y() - center.y()) <= vRadius;
    }

    private static List<Map<String, Object>> unresolvedOpsToMaps(List<CompanionStore.UnresolvedOpRecord> ops) {
        List<Map<String, Object>> list = new ArrayList<>(ops.size());
        for (CompanionStore.UnresolvedOpRecord op : ops) {
            Map<String, Object> m = new LinkedHashMap<>();
            m.put("op_id", op.opId());
            m.put("job_id", op.jobId());
            m.put("kind", op.kind());
            m.put("item_id", op.itemId());
            m.put("requested_count", op.requestedCount());
            m.put("confirmed_count", op.confirmedCount());
            m.put("pending_unknown_count", op.pendingUnknownCount());
            m.put("effects", op.effects());
            m.put("issued_at_tick", op.issuedAtTick());
            m.put("container_pos", op.containerPos() == null ? null : posToMap(op.containerPos()));
            list.add(m);
        }
        return list;
    }

    private static Map<String, Object> selfInventoryMenuToMap(WorldObservation.InventoryMenuView v) {
        List<Map<String, Object>> mainSlots = new ArrayList<>(v.mainSlots().size());
        for (WorldObservation.SelfMenuSlotView s : v.mainSlots()) {
            mainSlots.add(selfMenuSlotToMap(s));
        }
        List<Map<String, Object>> hotbarSlots = new ArrayList<>(v.hotbarSlots().size());
        for (WorldObservation.SelfMenuSlotView s : v.hotbarSlots()) {
            hotbarSlots.add(selfMenuSlotToMap(s));
        }
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("available", v.available());
        m.put("menu_origin", v.menuOrigin());
        m.put("self_view_id", v.selfViewId());
        m.put("container_id", v.containerId());
        m.put("menu_generation", v.menuGeneration());
        m.put("open_close_seq", v.openCloseSeq());
        m.put("inventory_revision", v.inventoryRevision());
        m.put("carried_empty", v.carriedEmpty());
        m.put("carried", v.carried() == null ? null : itemToMap(v.carried()));
        m.put("main_slots", mainSlots);
        m.put("hotbar_slots", hotbarSlots);
        m.put("reason", v.reason());
        return m;
    }

    private static Map<String, Object> selfMenuSlotToMap(WorldObservation.SelfMenuSlotView s) {
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("menu_slot_index", s.menuSlotIndex());
        m.put("section", s.section());
        m.put("hotbar_button", s.hotbarButton());
        m.put("item", s.item() == null ? null : itemToMap(s.item()));
        m.put("max_stack_size", s.maxStackSize());
        m.put("may_pickup", s.mayPickup());
        m.put("swap_allowed", s.swapAllowed());
        m.put("slot_class", s.slotClass());
        return m;
    }

    private static Map<String, Object> itemToMap(ItemView it) {
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("slot", it.slot());
        m.put("item_id", it.itemId());
        m.put("count", it.count());
        m.put("max_stack_size", it.maxStackSize());
        m.put("damage", it.damage());
        m.put("max_damage", it.maxDamage());
        m.put("nbt_hash", it.nbtHash() == null ? "" : it.nbtHash());
        return m;
    }

    private static List<Map<String, Object>> itemsToMaps(List<ItemView> items) {
        List<Map<String, Object>> list = new ArrayList<>(items.size());
        for (ItemView it : items) {
            list.add(itemToMap(it));
        }
        return list;
    }

    private static Map<String, Object> receiptToMap(JobReceiptView r) {
        List<Map<String, Object>> ops = new ArrayList<>(r.operations().size());
        for (OperationReceiptView op : r.operations()) {
            Map<String, Object> m = new LinkedHashMap<>();
            m.put("op_id", op.opId());
            m.put("step_id", op.stepId());
            m.put("kind", op.kind());
            m.put("item_id", op.itemId());
            m.put("requested_count", op.requestedCount());
            m.put("taken_count", op.takenCount());
            m.put("put_count", op.putCount());
            m.put("dropped_count", op.droppedCount());
            m.put("delivered_count", op.deliveredCount());
            m.put("pending_unknown_count", op.pendingUnknownCount());
            m.put("deficit_count", op.deficitCount());
            m.put("effects", op.effects().wire());
            m.put("evidence_source", op.evidenceSource().wire());
            m.put("late_evidence_applied", op.lateEvidenceApplied());
            m.put("issued_at_tick", op.issuedAtTick());
            m.put("settled_at_tick", op.settledAtTick());
            m.put("detail", op.detail());
            ops.add(m);
        }
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("effects", r.effects().wire());
        out.put("evidence_source", r.evidenceSource().wire());
        out.put("taken_count", r.takenCount());
        out.put("put_count", r.putCount());
        out.put("dropped_count", r.droppedCount());
        out.put("delivered_count", r.deliveredCount());
        out.put("pending_unknown_count", r.pendingUnknownCount());
        out.put("deficit_count", r.deficitCount());
        out.put("operations", ops);
        return out;
    }

    private static Map<String, Object> decisionTraceToMap(DecisionTraceView dt) {
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("engine_language", dt.engineLanguage());
        out.put("kotlin_decision_count", dt.kotlinDecisionCount());
        out.put("last_rule", dt.lastRule());
        out.put("recent_decisions", dt.recentDecisions());
        return out;
    }

    private static Map<String, Object> error(String code, String message) {
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("ok", false);
        out.put("error_code", code);
        out.put("message", message);
        return out;
    }

    @Nullable
    private static String optString(JsonObject obj, String key) {
        return (obj != null && obj.has(key) && !obj.get(key).isJsonNull()) ? obj.get(key).getAsString() : null;
    }

    @Nullable
    private static String optStringPair(JsonObject obj, String snake, String camel) {
        String s = optString(obj, snake);
        return s != null ? s : optString(obj, camel);
    }

    @Nullable
    private static Integer optIntPair(JsonObject obj, String snake, String camel) {
        if (obj.has(snake) && !obj.get(snake).isJsonNull()) return obj.get(snake).getAsInt();
        if (obj.has(camel) && !obj.get(camel).isJsonNull()) return obj.get(camel).getAsInt();
        return null;
    }

    @Nullable
    private static Boolean optBoolPair(JsonObject obj, String snake, String camel) {
        if (obj.has(snake) && !obj.get(snake).isJsonNull()) return obj.get(snake).getAsBoolean();
        if (obj.has(camel) && !obj.get(camel).isJsonNull()) return obj.get(camel).getAsBoolean();
        return null;
    }

    private static double round3(double v) {
        return Math.round(v * 1000.0) / 1000.0;
    }
}
