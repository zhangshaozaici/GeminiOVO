package io.github.zhangshaozaici.geminiovo.interaction;

import io.github.zhangshaozaici.geminiovo.companion.CompanionPlayer;
import io.github.zhangshaozaici.geminiovo.evidence.PacketEvidenceBus;
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto;
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.EffectsState;
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PlanStepDto;
import io.github.zhangshaozaici.geminiovo.protection.AccessPolicy;
import net.minecraft.world.inventory.LecternMenu;
import net.minecraft.world.inventory.LoomMenu;
import net.minecraft.world.inventory.StonecutterMenu;
import net.minecraft.world.item.WrittenBookItem;

import javax.annotation.Nullable;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.function.BooleanSupplier;

/** One observed control view per menu session. Store values only, never a menu or permission. */
public final class MenuControls {
    private record Page(int number, int count, PacketEvidenceBus.SlotItemSnapshot book) {
        static Page read(LecternMenu menu) {
            var stack = menu.getBook();
            return new Page(menu.getPage() + 1, WrittenBookItem.getPageCount(stack),
                PacketEvidenceBus.captureItemStack(0, stack));
        }

        boolean valid() {
            return number > 0 && number <= count && book.count() > 0;
        }
    }

    private record View(String id, MenuSession.Snapshot window, Page page) {}
    @Nullable private View observed;
    private record ListView(String version, MenuSession.Snapshot window, MenuChoices choices,
                            MenuListQuery query, String id) {}
    @Nullable private ListView listed;
    private record RemoteView(String version, MenuSession.Snapshot window, String source,
                              List<BlockPosDto> origins, RemoteMenuSource.Snapshot snapshot) {}
    @Nullable private RemoteView remote;

    public void invalidate() {
        observed = null;
        listed = null;
        remote = null;
    }

    public Map<String, Object> list(CompanionPlayer player, MenuSession.Snapshot window, MenuListQuery query,
                                    AccessPolicy policy) {
        if (!window.isExternalContainer()) return Map.of("source", query.source(), "state", "unreadable");
        if ("remote".equals(query.source())) return readRemote(player, window, query, policy);
        MenuChoices choices;
        try {
            choices = MenuChoices.read(player);
        } catch (RuntimeException unavailable) {
            invalidate();
            return Map.of("source", query.source(), "state", "unreadable");
        }
        if (choices == null) return Map.of("source", query.source(), "state", "unsupported");
        if (listed == null || !listed.window().sameMenuWindow(window) || !listed.choices().equals(choices)) {
            listed = new ListView(UUID.randomUUID().toString(), window, choices, query, UUID.randomUUID().toString());
        } else if (!listed.query().equals(query)) {
            listed = new ListView(listed.version(), window, choices, query, UUID.randomUUID().toString());
        }
        var page = query.filter(choices.rows(), listed.version());
        var out = page.payload();
        out.put("kind", choices.kind());
        out.put("menu_generation", window.menuGeneration());
        out.put("container_id", window.containerId());
        if (!"ready".equals(out.get("state"))) return out;
        if (choices.selected() >= 0 && choices.selected() < choices.rows().size())
            out.put("selected_row_id", choices.rows().get(choices.selected()).id());
        boolean selectable = player.containerMenu.getCarried().isEmpty() && !page.uniqueRows().isEmpty();
        out.put("operations", selectable ? List.of("select_row") : List.of());
        if (selectable) out.put("control_view_id", listed.id());
        return out;
    }

    /** Remote rows are never put in the selectable view. Re-read the source even on a same-tick query. */
    private Map<String, Object> readRemote(CompanionPlayer player, MenuSession.Snapshot window,
                                           MenuListQuery query, AccessPolicy policy) {
        var previous = remote;
        remote = null;
        if (!(player.containerMenu instanceof RemoteMenuSource source))
            return Map.of("source", "remote", "state", "unsupported");
        try {
            var scope = source.remoteInventory(player.getUUID());
            if (scope == null || scope.id().isBlank() || scope.origins().isEmpty())
                return Map.of("source", "remote", "state", "unreadable");
            for (var pos : scope.origins()) {
                if (policy.checkContainerAccess(player.serverLevel(), pos) != AccessPolicy.ContainerAccess.ALLOWED)
                    return Map.of("source", "remote", "state", "unreadable");
            }
            var snapshot = scope.read().get();
            if (snapshot == null)
                return Map.of("source", "remote", "state", "unavailable");
            boolean same = previous != null && previous.window().sameMenuWindow(window)
                && previous.source().equals(scope.id()) && previous.origins().equals(scope.origins())
                && previous.snapshot().equals(snapshot);
            remote = same ? previous : new RemoteView(UUID.randomUUID().toString(), window,
                scope.id(), scope.origins(), snapshot);
            var out = query.page(snapshot.rows(), remote.version());
            if (!snapshot.complete() && "ready".equals(out.get("state"))) {
                out.put("state", "partial");
                out.remove("total");
                out.put("truncated", true);
            }
            out.put("menu_generation", window.menuGeneration());
            out.put("container_id", window.containerId());
            out.put("operations", List.of());
            return out;
        } catch (RuntimeException unavailable) {
            remote = null;
            return Map.of("source", "remote", "state", "unavailable");
        }
    }

    public record Result(boolean succeeded, boolean issued, EffectsState effects, String detail) {
        static Result blocked(String detail) {
            return new Result(false, false, EffectsState.NONE, detail);
        }

        static Result unknown(String detail) {
            return new Result(false, true, EffectsState.UNKNOWN, detail);
        }
    }

    public Result press(CompanionPlayer player, MenuSession.Snapshot window, PlanStepDto step,
                        BooleanSupplier authorized, BooleanSupplier stopped) {
        if ("select_row".equals(step.rawExtras().get("control")))
            return select(player, window, step, authorized, stopped);
        View view = observed;
        if (view == null || !view.id().equals(step.rawExtras().get("control_view_id"))
            || !view.window().sameMenuWindow(window) || step.expectedMenuGen() == null
            || step.expectedMenuGen() != window.menuGeneration())
            return Result.blocked("Stale menu control view. Observe the menu again");
        if (!"set_page".equals(step.rawExtras().get("control")) || !(step.rawExtras().get("page") instanceof Integer target)
            || player.containerMenu.getClass() != LecternMenu.class)
            return Result.blocked("Unsupported menu control");
        var menu = (LecternMenu) player.containerMenu;
        if (!authorized.getAsBoolean()) return Result.blocked("Menu unavailable");
        Page before = Page.read(menu);
        if (!before.equals(view.page()) || !menu.getCarried().isEmpty()) {
            invalidate();
            return Result.blocked("Menu control state changed. Observe the menu again");
        }
        if (target < 1 || target > before.count())
            return Result.blocked("Page outside 1.." + before.count());
        if (target == before.number())
            return new Result(true, false, EffectsState.NONE, "Already at page=" + target);

        if (stopped.getAsBoolean() || !authorized.getAsBoolean() || view != observed)
            return Result.blocked("Stopped or menu invalid before set_page");
        // A write consumes the old view, including when the server accepts without making a change.
        invalidate();
        try {
            boolean accepted = menu.clickMenuButton(player, LecternMenu.BUTTON_PAGE_JUMP_RANGE_START + (target - 1));
            if (!authorized.getAsBoolean()) return Result.unknown("Menu changed after set_page. Inspect the menu");
            Page after = Page.read(menu);
            if (!menu.getCarried().isEmpty() || !before.book().equals(after.book()) || before.count() != after.count())
                return Result.unknown("Book or cursor changed after set_page. Inspect the menu");
            if (after.number() == target)
                return new Result(true, true, EffectsState.CONFIRMED, "set_page page=" + after.number() + "/" + after.count());
            if (after.equals(before))
                return new Result(false, true, EffectsState.NONE, "set_page unchanged page=" + after.number() + " accepted=" + accepted);
            return Result.unknown("Unexpected page=" + after.number() + " after set_page");
        } catch (RuntimeException unavailable) {
            return Result.unknown("Cannot verify set_page. Inspect the menu");
        }
    }

    private Result select(CompanionPlayer player, MenuSession.Snapshot window, PlanStepDto step,
                          BooleanSupplier authorized, BooleanSupplier stopped) {
        var view = listed;
        if (view == null || !view.id().equals(step.rawExtras().get("control_view_id"))
            || !view.window().sameMenuWindow(window) || step.expectedMenuGen() == null
            || step.expectedMenuGen() != window.menuGeneration()
            || !(step.rawExtras().get("page") instanceof Integer page) || page != view.query().pageNumber()
            || !(step.rawExtras().get("row_id") instanceof String row))
            return Result.blocked("Stale selection. Observe menu_list again");
        var menu = player.containerMenu;
        boolean issued = false;
        try {
            if (!authorized.getAsBoolean() || !menu.getCarried().isEmpty()) return Result.blocked("Menu unavailable");
            var before = MenuChoices.read(player);
            if (!view.choices().equals(before)) {
                invalidate();
                return Result.blocked("Menu list changed. Observe menu_list again");
            }
            int index = view.query().filter(before.rows(), view.version()).uniqueRows().getOrDefault(row, -1);
            if (index < 0) return Result.blocked("Ambiguous row or outside the observed page");
            if (before.selected() == index)
                return before.verified(player, index)
                    ? new Result(true, false, EffectsState.NONE, "Already selected row=" + row)
                    : Result.blocked("Already selected but preview unavailable. Inspect the menu");
            var inventory = MenuChoices.inventory(player);
            if (stopped.getAsBoolean() || !authorized.getAsBoolean() || view != listed)
                return Result.blocked("Stopped or menu invalid before select_row");
            invalidate();
            issued = true;
            menu.clickMenuButton(player, index);
            if (!authorized.getAsBoolean()) return Result.unknown("Menu changed after select_row. Inspect the menu");
            var after = MenuChoices.read(player);
            if (!menu.getCarried().isEmpty() || !inventory.equals(MenuChoices.inventory(player))
                || !before.sameCandidates(after))
                return Result.unknown("Menu, inventory or cursor changed after select_row. Inspect the menu");
            if (after.verified(player, index))
                return new Result(true, true, EffectsState.CONFIRMED,
                    "select_row row=" + row + " preview=" + after.preview().itemId() + " x" + after.preview().count());
            if (before.equals(after)) return new Result(false, true, EffectsState.NONE, "select_row unchanged");
            return Result.unknown("Unexpected selection or preview. Inspect the menu");
        } catch (RuntimeException unavailable) {
            invalidate();
            return issued ? Result.unknown("Cannot verify select_row. Inspect the menu") : Result.blocked("Menu unavailable");
        }
    }

    /** Called after the read gate. Getters establish the initial state even without a listener event. */
    public Map<String, Object> observe(CompanionPlayer player, MenuSession.Snapshot window, Map<Integer, Integer> data) {
        var menu = player.containerMenu;
        if (!window.isExternalContainer()) return Map.of("state", "unreadable");
        if (menu.getClass() == LecternMenu.class) {
            Page page = Page.read((LecternMenu) menu);
            if (!page.valid() || !menu.stillValid(player) || !menu.getCarried().isEmpty()) {
                invalidate();
                return Map.of("state", "unavailable", "operations", List.of());
            }
            if (observed == null || !observed.window().sameMenuWindow(window) || !page.equals(observed.page()))
                observed = new View(UUID.randomUUID().toString(), window, page);
            return Map.of("state", "available", "source", "menu", "control_view_id", observed.id(),
                "page", page.number(), "page_count", page.count(), "operations", List.of("set_page"));
        }
        observed = null;
        int size;
        if (menu.getClass() == StonecutterMenu.class) size = ((StonecutterMenu) menu).getNumRecipes();
        else if (menu.getClass() == LoomMenu.class) size = ((LoomMenu) menu).getSelectablePatterns().size();
        else return Map.of("state", "unsupported", "operations", List.of());
        // The initial DataSlot can hold zero even when there is no first row.
        Integer index = data.get(0);
        if (index == null) return Map.of("state", "unreadable");
        return Map.of("state", "read_only", "source", "menu", "selected_index",
            index >= 0 && index < size ? index : -1, "operations", List.of());
    }
}
