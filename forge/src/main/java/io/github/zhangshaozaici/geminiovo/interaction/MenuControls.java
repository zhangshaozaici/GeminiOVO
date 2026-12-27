package io.github.zhangshaozaici.geminiovo.interaction;

import io.github.zhangshaozaici.geminiovo.companion.CompanionPlayer;
import io.github.zhangshaozaici.geminiovo.evidence.PacketEvidenceBus;
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.EffectsState;
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PlanStepDto;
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

    public void invalidate() {
        observed = null;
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
        invalidate();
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
