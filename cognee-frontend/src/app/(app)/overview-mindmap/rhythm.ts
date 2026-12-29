/** Frame-rate independent smoothing factor. */
export function approach(rate: number, dt: number): number {
  return 1 - Math.exp(-rate * dt);
}

export type RhythmEvent = "beat" | "accent" | "surge";

/**
 * The shared pulse of the scene. Tension builds for 15 to 25 seconds, everything holds its
 * breath, then the network surges. Between surges, beats fall at uneven intervals.
 * Every other system reads these values but keeps its own inertia, so nothing moves in lockstep.
 */
export class Rhythm {
  /** Integrated data-flow clock. Shaders read this instead of time. */
  flow = 0;
  rate = 1;
  beat = 0;
  surge = 0;
  tension = 0;
  holding = false;
  /** Off: tension idles halfway, so beats and flow go on but nothing ever surges. */
  bursts = true;

  private wait = 0.8;
  private phrase = 0;
  private gait: "steady" | "rush" | "sparse" = "steady";
  private hold = 0;
  private buildUp: number;

  constructor(private readonly random: () => number) {
    this.buildUp = 9 + random() * 4;
  }

  update(dt: number): RhythmEvent[] {
    const events: RhythmEvent[] = [];
    this.beat *= Math.exp(-dt * 3.4);
    this.surge *= Math.exp(-dt * (this.bursts ? 0.85 : 5));

    if (!this.bursts) {
      this.holding = false;
      this.tension += (0.4 - this.tension) * approach(1.5, dt);
    }
    if (this.holding) {
      this.hold -= dt;
      if (this.hold <= 0) {
        this.holding = false;
        this.tension = 0;
        this.surge = 1;
        this.beat = 1;
        this.buildUp = 15 + this.random() * 10;
        this.wait = 0.5;
        events.push("surge");
      }
    } else {
      if (this.bursts) this.tension = Math.min(1, this.tension + dt / this.buildUp);
      this.wait -= dt;
      if (this.wait <= 0) {
        const accent = this.phrase <= 0;
        this.beat = Math.max(this.beat, accent ? 0.9 : 0.4 + this.random() * 0.3);
        events.push(accent ? "accent" : "beat");
        this.wait += this.nextInterval();
      }
      if (this.tension >= 1) {
        this.holding = true;
        this.hold = 0.75 + this.random() * 0.5;
      }
    }

    const target = this.holding ? 0.05 : 0.5 + this.tension * 0.45 + this.beat * 1.3 + this.surge * 4.2;
    this.rate += (target - this.rate) * approach(target > this.rate ? 7 : 2.2, dt);
    this.flow += this.rate * dt;
    return events;
  }

  private nextInterval(): number {
    if (this.phrase <= 0) {
      const roll = this.random();
      this.gait = roll < 0.4 ? "steady" : roll < 0.75 ? "rush" : "sparse";
      this.phrase = this.gait === "rush" ? 4 + Math.floor(this.random() * 4) : 2 + Math.floor(this.random() * 3);
    }
    this.phrase -= 1;
    if (this.gait === "rush") return 0.17 + this.random() * 0.14;
    if (this.gait === "sparse") return 1.3 + this.random() * 1.1;
    return 0.6 + this.random() * 0.25;
  }
}

/** One rotating body: shifts between gears with inertia, and turns its shells on a damped spring. */
export class Motor {
  angle: number;
  velocity: number;
  energy = 0;
  twist = 0;
  private twistVelocity = 0;
  private twistGoal = 0;
  private gear = 1;
  private gearLeft: number;

  constructor(
    private readonly cruise: number,
    private readonly random: () => number,
    /** Furthest the shells may turn from rest, in radians per shell. */
    private readonly twistLimit = Infinity,
  ) {
    this.angle = random() * Math.PI * 2;
    this.velocity = cruise;
    this.gearLeft = random() * 5;
  }

  /** Moves the spring target. */
  kick(amount: number): void {
    this.twistGoal = Math.min(this.twistLimit, Math.max(-this.twistLimit, this.twistGoal + amount));
  }

  update(dt: number, rate: number): void {
    this.gearLeft -= dt;
    if (this.gearLeft <= 0) {
      const roll = this.random();
      if (roll < 0.45) {
        this.gear = 1;
        this.gearLeft = 3 + this.random() * 4;
      } else if (roll < 0.65) {
        this.gear = 0.3;
        this.gearLeft = 2 + this.random() * 2;
      } else if (roll < 0.82) {
        this.gear = 0;
        this.gearLeft = 0.7 + this.random() * 1.4;
      } else {
        this.gear = 3;
        this.gearLeft = 1 + this.random();
      }
    }
    const goal = this.cruise * this.gear * (0.55 + 0.45 * Math.min(rate, 3)) * (1 + this.energy * 1.4);
    const faster = Math.abs(goal) > Math.abs(this.velocity);
    this.velocity += (goal - this.velocity) * approach(faster ? 1.8 : 0.9, dt);
    this.angle += this.velocity * dt;
    this.energy *= Math.exp(-dt * 0.8);

    // Slightly underdamped: arrives fast, overshoots a little, settles.
    const steps = Math.max(1, Math.ceil(dt / 0.012));
    const h = dt / steps;
    for (let i = 0; i < steps; i += 1) {
      this.twistVelocity += ((this.twistGoal - this.twist) * 42 - this.twistVelocity * 7.4) * h;
      this.twist += this.twistVelocity * h;
    }
  }
}
