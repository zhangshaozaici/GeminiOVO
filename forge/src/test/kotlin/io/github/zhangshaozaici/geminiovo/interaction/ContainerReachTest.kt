package io.github.zhangshaozaici.geminiovo.interaction

import io.github.zhangshaozaici.geminiovo.companion.CompanionPlayer.FacingArbitrator
import io.github.zhangshaozaici.geminiovo.interaction.TargetReachPolicy.*
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto
import io.github.zhangshaozaici.geminiovo.navigation.TerrainSnapshot
import io.github.zhangshaozaici.geminiovo.navigation.TerrainSnapshot.CellKind
import net.minecraft.world.phys.Vec3
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test

class ContainerReachTest {
    @Test
    fun `a visible edge opens a partially occluded container only under the actual crosshair`() {
        val snap = TerrainSnapshot.forTesting(-1, 6, 64, 67, -2, 4)
        for (x in -1..6) for (y in 64..67) for (z in -2..4) snap.setCell(x, y, z, CellKind.PASSABLE)
        val target = BlockPosDto(3, 65, 0)
        val eye = Vec3(0.5, 65.62, 2.0)
        snap.setCell(3, 65, 0, CellKind.SOLID)
        snap.setCell(2, 65, 1, CellKind.SOLID)
        val port = snap.asRaycastPort()
        val center = Vec3.atCenterOf(target.toBlockPos())
        assertNotEquals(target.toBlockPos(), port.clipFirstHit(eye, center).blockPos())
        val candidate = TargetReachPolicy.resolve(port, eye, ActionKind.CONTAINER, target, null, null, null, TickBudget.defaultTick())
        assertTrue(candidate.reachable(), candidate.failureReason())
        fun hit(point: Vec3): net.minecraft.world.phys.BlockHitResult? {
            val angles = FacingArbitrator.anglesToward(eye, point)
            return MenuTransfers.containerHit(port, eye, angles[0], angles[1], target, 5.0)
        }
        assertNull(hit(center))
        assertEquals(target.toBlockPos(), hit(candidate.hitVec()!!)?.blockPos)
        snap.setCell(2, 65, 0, CellKind.SOLID)
        assertNull(hit(candidate.hitVec()!!))
        snap.setCell(2, 65, 0, CellKind.PASSABLE)
        snap.setCell(2, 65, 1, CellKind.PASSABLE)
        assertNull(hit(Vec3(-0.5, 65.62, 2.0)), "The visible center cannot authorize a click behind the player")
    }
}
