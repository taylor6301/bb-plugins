// Which of the speech service's front-end addresses to connect to.
//
// speech.platform.bing.com resolves to several addresses, and on 2026-12-06
// one of them (150.171.27.10, from both brain and Taylor's Mac) closed most
// connections straight away (code 1006, no audio) and streamed slowly when it
// did answer, while its sibling answered everything in under a second. The
// operating system hands out the addresses in turn, so retries kept landing
// on the bad one. This remembers the address that last worked, and after a
// refusal moves to another for a while.
import type { LookupFunction } from "node:net";

export class AddressPicker {
  private readonly refusedUntil = new Map<string, number>();
  private preferred: string | null = null;
  private readonly banMs: number;
  private readonly now: () => number;

  constructor(banMs = 120_000, now: () => number = Date.now) {
    this.banMs = banMs;
    this.now = now;
  }

  /** The address to try next, or null when there is nothing to choose between. */
  pick(addresses: readonly string[]): string | null {
    if (addresses.length === 0) return null;
    const time = this.now();
    const open = (address: string) => (this.refusedUntil.get(address) ?? 0) <= time;
    if (this.preferred !== null && addresses.includes(this.preferred) && open(this.preferred)) return this.preferred;
    const first = addresses.find(open);
    if (first !== undefined) return first;
    // Every address refused recently: the one whose refusal is oldest.
    return [...addresses].sort((a, b) => (this.refusedUntil.get(a) ?? 0) - (this.refusedUntil.get(b) ?? 0))[0] ?? null;
  }

  worked(address: string): void {
    this.preferred = address;
    this.refusedUntil.delete(address);
  }

  refused(address: string): void {
    this.refusedUntil.set(address, this.now() + this.banMs);
    if (this.preferred === address) this.preferred = null;
  }
}

/** A DNS lookup that always answers with one address, keeping the hostname for TLS and the Host header. */
export function pinnedLookup(address: string): LookupFunction {
  return (_hostname, options, callback) => {
    if (options.all === true) callback(null, [{ address, family: 4 }]);
    else callback(null, address, 4);
  };
}
