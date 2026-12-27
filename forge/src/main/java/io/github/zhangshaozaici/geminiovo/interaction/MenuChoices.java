package io.github.zhangshaozaici.geminiovo.interaction;

import io.github.zhangshaozaici.geminiovo.companion.CompanionPlayer;
import io.github.zhangshaozaici.geminiovo.evidence.PacketEvidenceBus.SlotItemSnapshot;
import io.github.zhangshaozaici.geminiovo.interaction.MenuListQuery.Row;
import net.minecraft.nbt.CompoundTag;
import net.minecraft.nbt.ListTag;
import net.minecraft.network.chat.Component;
import net.minecraft.world.inventory.LoomMenu;
import net.minecraft.world.inventory.StonecutterMenu;
import net.minecraft.world.item.BlockItem;
import net.minecraft.world.item.DyeItem;
import net.minecraft.world.level.block.entity.BannerBlockEntity;
import net.minecraft.world.level.block.entity.BannerPattern;
import net.minecraft.world.level.block.entity.BlockEntityType;

import javax.annotation.Nullable;
import java.util.ArrayList;
import java.util.List;

import static io.github.zhangshaozaici.geminiovo.evidence.PacketEvidenceBus.captureItemStack;

/** Ordered candidates read from the live menu. Keep identities and input variants, never live recipes or slots. */
record MenuChoices(String kind, List<Row> rows, List<SlotItemSnapshot> inputs,
                   List<SlotItemSnapshot> recipeResults, int selected, SlotItemSnapshot preview) {
    @Nullable static MenuChoices read(CompanionPlayer player) {
        var menu = player.containerMenu;
        var rows = new ArrayList<Row>();
        if (menu.getClass() == StonecutterMenu.class) {
            var stone = (StonecutterMenu) menu;
            var results = new ArrayList<SlotItemSnapshot>();
            for (var recipe : stone.getRecipes()) {
                var stack = recipe.getResultItem(player.serverLevel().registryAccess());
                var item = captureItemStack(0, stack);
                results.add(item);
                rows.add(new Row(recipe.getId().toString(), stack.copy().getHoverName().getString(), item.itemId(), item.count()));
            }
            return new MenuChoices("recipes", List.copyOf(rows),
                List.of(captureItemStack(0, stone.getSlot(StonecutterMenu.INPUT_SLOT).getItem())),
                List.copyOf(results), stone.getSelectedRecipeIndex(),
                captureItemStack(0, stone.getSlot(StonecutterMenu.RESULT_SLOT).getItem()));
        }
        if (menu.getClass() == LoomMenu.class) {
            var loom = (LoomMenu) menu;
            var banner = captureItemStack(0, loom.getBannerSlot().getItem());
            var color = loom.getDyeSlot().getItem().getItem() instanceof DyeItem dye ? dye.getDyeColor().getName() : "";
            for (var pattern : loom.getSelectablePatterns()) {
                var key = pattern.unwrapKey().orElseThrow().location();
                var label = "block." + key.getNamespace() + ".banner." + key.getPath() + "." + color;
                var name = Component.translatableWithFallback(label, key.getPath().replace('_', ' ')).getString();
                rows.add(new Row(key.toString(), name, banner.itemId(), 1));
            }
            return new MenuChoices("patterns", List.copyOf(rows), List.of(banner,
                captureItemStack(1, loom.getDyeSlot().getItem()), captureItemStack(2, loom.getPatternSlot().getItem())),
                List.of(), loom.getSelectedBannerPatternIndex(), captureItemStack(0, loom.getResultSlot().getItem()));
        }
        return null;
    }

    boolean sameCandidates(MenuChoices other) {
        return other != null && kind.equals(other.kind) && inputs.equals(other.inputs)
            && rows.equals(other.rows) && recipeResults.equals(other.recipeResults);
    }

    boolean verified(CompanionPlayer player, int target) {
        if (selected != target || preview.count() <= 0) return false;
        if (player.containerMenu instanceof StonecutterMenu) return preview.equals(recipeResults.get(target));
        // Compare the entire preview, including earlier layers, dye and banner variant. Work on a copy only.
        var loom = (LoomMenu) player.containerMenu;
        var banner = loom.getBannerSlot().getItem().copyWithCount(1);
        if (!(loom.getDyeSlot().getItem().getItem() instanceof DyeItem dye)) return false;
        var data = BlockItem.getBlockEntityData(banner);
        if (data == null) data = new CompoundTag();
        ListTag layers = BannerBlockEntity.getItemPatterns(banner);
        if (layers == null) layers = new ListTag();
        layers.addAll(new BannerPattern.Builder().addPattern(loom.getSelectablePatterns().get(target),
            dye.getDyeColor()).toListTag());
        data.put(BannerBlockEntity.TAG_PATTERNS, layers);
        BlockItem.setBlockEntityData(banner, BlockEntityType.BANNER, data);
        return preview.equals(captureItemStack(0, banner));
    }

    static List<SlotItemSnapshot> inventory(CompanionPlayer player) {
        var inventory = player.getInventory();
        var stacks = new ArrayList<SlotItemSnapshot>();
        for (int i = 0; i < inventory.getContainerSize(); i++) {
            var stack = inventory.getItem(i);
            if (!stack.isEmpty()) stacks.add(captureItemStack(i, stack));
        }
        return stacks;
    }
}
