package io.github.zhangshaozaici.geminiovo.interaction;

import cpw.mods.modlauncher.Launcher;
import cpw.mods.modlauncher.api.IEnvironment;
import cpw.mods.modlauncher.api.ITransformerActivity;
import net.minecraft.world.inventory.Slot;
import net.minecraft.world.item.ItemStack;
import org.objectweb.asm.ClassReader;
import org.objectweb.asm.Type;
import org.objectweb.asm.tree.AbstractInsnNode;
import org.objectweb.asm.tree.ClassNode;
import org.objectweb.asm.tree.FieldInsnNode;
import org.objectweb.asm.tree.JumpInsnNode;
import org.objectweb.asm.tree.MethodInsnNode;
import org.objectweb.asm.tree.MethodNode;
import org.objectweb.asm.tree.TypeInsnNode;
import org.objectweb.asm.tree.VarInsnNode;

import java.io.IOException;

import static org.objectweb.asm.Opcodes.*;

/** Recognize direct Slot delegates with local result counters or window-close notifications.
 * Inspect once per class without invoking a writer or simulating a click on the live inventory. */
final class SlotCallbacks {
    private SlotCallbacks() {}

    static boolean forwardsToSlot(Class<?> type) {
        if (type.getSuperclass() != Slot.class) return false;
        try (var bytes = type.getResourceAsStream("/" + Type.getInternalName(type) + ".class")) {
            // Class resources describe the original jar. Do not infer callback behavior
            // from those bytes if ModLauncher recorded a transformer or plugin rewrite.
            if (bytes == null || Launcher.INSTANCE != null && Launcher.INSTANCE.environment()
                .getProperty(IEnvironment.Keys.AUDITTRAIL.get()).map(audit -> audit.getActivityFor(type.getName())
                    .stream().anyMatch(a -> a.getType() != ITransformerActivity.Type.REASON)).orElse(true)) return false;
            var node = new ClassNode();
            new ClassReader(bytes).accept(node, ClassReader.SKIP_DEBUG | ClassReader.SKIP_FRAMES);
            if (!node.name.equals(Type.getInternalName(type)) || !node.superName.equals(Type.getInternalName(Slot.class))
                || node.fields.stream().anyMatch(field -> field.name.equals("container") || field.name.equals("f_40218_")))
                return false;
            boolean result = false, count = false, notification = false, award = false;
            for (var method : node.methods) {
                switch (method.name) {
                    case "hasItem", "m_6657_" -> { return false; }
                    case "checkTakeAchievements", "m_5845_" -> {
                        if (!awardsResult(new Code(node, method))) return false;
                        award = true;
                    }
                    case "remove", "m_6201_" -> {
                        if (!removesRequestedCount(node, method)) return false;
                        count = true;
                    }
                    case "onTake", "m_142406_" -> {
                        var code = new Code(node, method);
                        if (!code.load(ALOAD, 0) || !code.load(ALOAD, 2)
                            || !code.call(INVOKEVIRTUAL, node.name, "(" + STACK + ")V", "checkTakeAchievements", "m_5845_")
                            || !code.load(ALOAD, 0) || !code.load(ALOAD, 1) || !code.load(ALOAD, 2)
                            || !code.call(INVOKESPECIAL, node.superName, "(" + PLAYER + STACK + ")V", method.name)
                            || !code.op(RETURN) || !code.done()) return false;
                        result = true;
                    }
                    case "setChanged", "m_6654_" -> {
                        if (!notifiesWhenEmpty(node, method)) return false;
                        notification = true;
                    }
                }
            }
            return notification ? !result && !count && !award : result && count && award;
        } catch (IOException | RuntimeException unavailable) {
            return false;
        }
    }

    // Allow an optional local result counter before super.remove(n). No arithmetic,
    // alternate receiver or branch into the middle of that delegation is valid.
    private static boolean removesRequestedCount(ClassNode slot, MethodNode method) {
        var code = new Code(slot, method);
        if (!code.load(ALOAD, 0)) return false;
        if (code.call(INVOKEVIRTUAL, slot.name, "()Z", "hasItem", "m_6657_")) {
            var empty = code.jump(IFEQ);
            if (!code.load(ALOAD, 0) || !code.op(DUP)) return false;
            var count = code.field(GETFIELD, "I");
            if (count == null || !code.load(ILOAD, 1) || !code.load(ALOAD, 0)
                || !code.call(INVOKEVIRTUAL, slot.name, "()" + STACK, "getItem", "m_7993_")
                || !code.call(INVOKEVIRTUAL, ITEM, "()I", "getCount", "m_41613_")
                || !code.call(INVOKESTATIC, "java/lang/Math", "(II)I", "min")
                || !code.op(IADD) || !count.equals(code.field(PUTFIELD, "I"))
                || !code.at(empty) || !code.load(ALOAD, 0)) return false;
        }
        return code.load(ILOAD, 1) && code.call(INVOKESPECIAL, slot.superName, "(I)" + STACK, method.name)
            && code.op(ARETURN) && code.done();
    }

    private static final String ITEM = Type.getInternalName(ItemStack.class);
    private static final String STACK = Type.getDescriptor(ItemStack.class);

    /** Match only straight-line instructions and explicit forward branches. */
    private static final class Code {
        private final String owner;
        private AbstractInsnNode current;
        Code(ClassNode slot, MethodNode method) {
            owner = slot.name;
            current = method.tryCatchBlocks.isEmpty() ? next(method.instructions.getFirst()) : null;
        }
        private static AbstractInsnNode next(AbstractInsnNode op) {
            while (op != null && op.getOpcode() < 0) op = op.getNext();
            return op;
        }
        boolean done() { return current == null; }
        boolean at(AbstractInsnNode target) { return target != null && current == target; }
        boolean op(int opcode) {
            if (current == null || current.getOpcode() != opcode) return false;
            current = next(current.getNext());
            return true;
        }
        String type(int opcode) {
            return current instanceof TypeInsnNode t && op(opcode) ? t.desc : null;
        }
        boolean read(String name, String descriptor) {
            return load(ALOAD, 0) && name.equals(field(GETFIELD, descriptor));
        }
        boolean load(int opcode, int index) {
            return current instanceof VarInsnNode var && var.var == index && op(opcode);
        }
        AbstractInsnNode jump(int opcode) {
            return current instanceof JumpInsnNode branch && op(opcode) ? next(branch.label) : null;
        }
        String field(int opcode, String descriptor) {
            return current instanceof FieldInsnNode f && f.owner.equals(owner) && f.desc.equals(descriptor)
                && op(opcode) ? f.name : null;
        }
        boolean call(int opcode, String receiver, String descriptor, String... names) {
            return current instanceof MethodInsnNode call && call.owner.equals(receiver)
                && call.desc.equals(descriptor) && java.util.List.of(names).contains(call.name) && op(opcode);
        }
    }

    private static final String PLAYER_NAME = "net/minecraft/world/entity/player/Player";
    private static final String PLAYER = "L" + PLAYER_NAME + ";";
    private static final String SERVER = "net/minecraft/server/level/ServerPlayer";
    private static final String CONTAINER = "Lnet/minecraft/world/Container;";

    private static boolean notifiesWhenEmpty(ClassNode slot, MethodNode method) {
        var code = new Code(slot, method);
        if (!code.load(ALOAD, 0) || !code.call(INVOKESPECIAL, slot.superName, "()V", method.name)) return false;
        if (code.load(ALOAD, 0)) {
            if (!code.call(INVOKEVIRTUAL, slot.name, "()" + STACK, "getItem", "m_7993_")
                || !code.call(INVOKEVIRTUAL, ITEM, "()I", "getCount", "m_41613_")) return false;
            var notEmpty = code.jump(IFNE);
            if (!code.load(ALOAD, 0) || code.field(GETFIELD, "L" + SERVER + ";") == null
                || !code.call(INVOKEVIRTUAL, SERVER, "()V", "closeContainer", "m_6915_")
                || !code.at(notEmpty)) return false;
        }
        return code.op(RETURN) && code.done();
    }

    private static boolean awardsResult(Code code) {
        // If present, the recipe notification must use this.container and the same
        // player used for onCraftedBy and the event. No other player callback is local.
        if (!code.load(ALOAD, 1) || !code.load(ALOAD, 0)) return false;
        String player = code.field(GETFIELD, PLAYER);
        if (player == null || !code.call(INVOKEVIRTUAL, PLAYER_NAME, "()Lnet/minecraft/world/level/Level;", "level", "m_9236_")
            || !code.read(player, PLAYER) || !code.load(ALOAD, 0)) return false;
        String count = code.field(GETFIELD, "I");
        if (count == null || !code.call(INVOKEVIRTUAL, ITEM, "(Lnet/minecraft/world/level/Level;" + PLAYER + "I)V",
            "onCraftedBy", "m_41678_") || !code.load(ALOAD, 0)) return false;
        if (player.equals(code.field(GETFIELD, PLAYER))) {
            if (!SERVER.equals(code.type(INSTANCEOF))) return false;
            var client = code.jump(IFEQ);
            if (!code.load(ALOAD, 0)) return false;
            String container = code.field(GETFIELD, CONTAINER);
            if (!"container".equals(container) && !"f_40218_".equals(container)) return false;
            String receiver = code.type(INSTANCEOF);
            var other = code.jump(IFEQ);
            if (receiver == null || !code.read(container, CONTAINER) || !receiver.equals(code.type(CHECKCAST))
                || !code.read(player, PLAYER) || !SERVER.equals(code.type(CHECKCAST))
                || !code.call(INVOKEVIRTUAL, receiver, "(L" + SERVER + ";)V", "unlockRecipes")
                || !code.at(client) || !code.at(other) || !code.load(ALOAD, 0)) return false;
        }
        return code.op(ICONST_0) && count.equals(code.field(PUTFIELD, "I"))
            && code.read(player, PLAYER) && code.load(ALOAD, 1)
            && code.call(INVOKESTATIC, "net/minecraftforge/event/ForgeEventFactory", "(" + PLAYER + STACK + ")V",
                "firePlayerSmeltedEvent")
            && code.op(RETURN) && code.done();
    }
}
