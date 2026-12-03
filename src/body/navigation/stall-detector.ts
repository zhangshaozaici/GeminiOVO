import { distance } from './terrain.js';

/**
 * Unified fast stall detector (350-500ms trigger window) for ground, water,
 * travel, and recenter movement loops, replacing the 1500ms StuckWatchdog wait.
 */
export class StallDetector {
  now!: () => number;
  windowMs!: number;
  stallThreshold!: number;
  epsilon!: number;
  onStall: any;
  pendingWrite: any;
  start!: number | null;
  stalls!: number;
  pulled!: boolean;
  anchor: any;
  stalledSince!: number;

  constructor({
    now = () => performance.now(),
    windowMs = 200,
    stallThreshold = 2,
    epsilon = 0.08,
    onStall,
    pendingWrite,
  }: Record<string, any> = {}) {
    Object.assign(this, { now, windowMs, stallThreshold, epsilon, onStall, pendingWrite });
    this.pause();
  }

  pause() {
    this.start = null;
    this.stalls = 0;
    this.pulled = false;
  }

  pullback() {
    if (this.start !== null) this.pulled = true;
  }

  sample(pos: any, movingIntent: any, waypoint: any) {
    if (movingIntent !== true || this.pendingWrite?.()) {
      this.pause();
      return false;
    }
    const now = this.now();
    const remaining = waypoint && distance(pos, waypoint);
    if (this.start === null) {
      this.start = now;
      this.anchor = { ...pos };
      return false;
    }
    const windows = Math.floor((now - this.start) / this.windowMs);
    if (!windows) return false;
    const progress = waypoint
      ? Math.max(
          distance(this.anchor, waypoint) - remaining,
          Math.abs(this.anchor.y - waypoint.y) - Math.abs(pos.y - waypoint.y)
        )
      : distance(pos, this.anchor);
    const before = this.stalls;
    this.stalls = this.pulled || progress < this.epsilon ? before + windows : 0;
    if (!before) this.stalledSince = this.start;
    this.start = this.stalls ? this.start + windows * this.windowMs : now;
    this.anchor = { ...pos };
    this.pulled = false;
    if (before < this.stallThreshold && this.stalls >= this.stallThreshold) {
      this.onStall?.(now - this.stalledSince);
    }
    return this.stalls >= this.stallThreshold;
  }
}
