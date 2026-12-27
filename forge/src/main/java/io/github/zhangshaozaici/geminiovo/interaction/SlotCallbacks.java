package io.github.zhangshaozaici.geminiovo.interaction;

import net.minecraft.world.inventory.Slot;
import net.minecraft.world.item.ItemStack;
import org.objectweb.asm.ClassReader;
import org.objectweb.asm.Type;
import org.objectweb.asm.tree.ClassNode;
import org.objectweb.asm.tree.FieldInsnNode;
import org.objectweb.asm.tree.MethodInsnNode;
import org.objectweb.asm.tree.MethodNode;

import java.io.IOException;

import static org.objectweb.asm.Opcodes.*;

/** Recognize direct Slot delegates with local result counters or window-close notifications.
 * Inspect once per class without invoking a writer or simulating a click on the live inventory. */
final class SlotCallbacks {
    private SlotCallbacks() {}

    static boolean forwardsToSlot(Class<?> type) {
        if (type.getSuperclass() != Slot.class) return false;
        try (var bytes = type.getResourceAsStream("/" + Type.getInternalName(type) + ".class")) {
            if (bytes == null) return false;
            var node = new ClassNode();
            new ClassReader(bytes).accept(node, ClassReader.SKIP_DEBUG | ClassReader.SKIP_FRAMES);
            boolean result = false, count = false, notification = false, award = false;
            for (var method : node.methods) {
                switch (method.name) {
                    case "hasItem", "m_6657_" -> { return false; }
                    case "checkTakeAchievements", "m_5845_" -> {
                        if (!delegates(node, method)) return false;
                        award = true;
                    }
                    case "remove", "m_6201_" -> {
                        if (!delegates(node, method)) return false;
                        count = true;
                    }
                    case "onTake", "m_142406_" -> {
                        if (!delegates(node, method)) return false;
                        result = true;
                    }
                    case "setChanged", "m_6654_" -> {
                        if (!delegates(node, method)) return false;
                        notification = true;
                    }
                }
            }
            return result && count && award || !result && !count && !award && notification;
        } catch (IOException | RuntimeException unavailable) {
            return false;
        }
    }

    private static boolean delegates(ClassNode slot, MethodNode method) {
        boolean award = method.name.equals("checkTakeAchievements") || method.name.equals("m_5845_");
        boolean forwarded = false;
        for (var op : method.instructions) {
            if (op instanceof MethodInsnNode call) {
                if (award) {
                    // A result slot may publish the native smelt event, award the player
                    // and reset its counter. Reject any slot, stack or inventory mutation.
                    if (call.owner.equals("net/minecraftforge/event/ForgeEventFactory")
                        && call.name.equals("firePlayerSmeltedEvent")) forwarded = true;
                    else if (!(call.desc.equals("(Lnet/minecraft/server/level/ServerPlayer;)V")
                        && call.getOpcode() == INVOKEVIRTUAL)
                        && !(call.owner.equals("net/minecraft/world/entity/player/Player")
                            && call.desc.equals("()Lnet/minecraft/world/level/Level;"))
                        && !(call.owner.equals(Type.getInternalName(ItemStack.class))
                            && (call.name.equals("onCraftedBy") || call.name.equals("m_41678_")))) return false;
                } else if (call.getOpcode() == INVOKESPECIAL && call.owner.equals(slot.superName)
                    && call.name.equals(method.name) && call.desc.equals(method.desc)) {
                    if (forwarded) return false;
                    forwarded = true;
                } else if (!bookkeeping(slot.name, call)) return false;
            } else if (op instanceof FieldInsnNode field) {
                if (op.getOpcode() != GETFIELD && !(op.getOpcode() == PUTFIELD
                    && field.owner.equals(slot.name) && field.desc.equals("I"))) return false;
            } else if (op.getOpcode() >= 0) {
                switch (op.getOpcode()) {
                    case ALOAD, ILOAD, DUP, IADD, IFEQ, IFNE, RETURN, ARETURN, INSTANCEOF, CHECKCAST, ICONST_0 -> {}
                    default -> { return false; }
                }
            }
        }
        return forwarded;
    }

    private static boolean bookkeeping(String owner, MethodInsnNode call) {
        return switch (call.name) {
            case "hasItem", "m_6657_", "getItem", "m_7993_", "checkTakeAchievements", "m_5845_" ->
                call.owner.equals(owner) && (call.desc.equals("()Z") || call.desc.equals("()Lnet/minecraft/world/item/ItemStack;")
                    || call.desc.equals("(Lnet/minecraft/world/item/ItemStack;)V"));
            case "getCount", "m_41613_" -> call.owner.equals(Type.getInternalName(ItemStack.class));
            case "min" -> call.owner.equals("java/lang/Math") && call.desc.equals("(II)I");
            case "closeContainer", "m_6915_" -> call.desc.equals("()V") &&
                (call.owner.equals("net/minecraft/server/level/ServerPlayer")
                    || call.owner.equals("net/minecraft/world/entity/player/Player"));
            default -> false;
        };
    }
}
