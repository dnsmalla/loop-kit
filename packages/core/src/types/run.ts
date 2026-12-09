import type { RunManagerDeps } from "../run-manager.ts";

/** The finished-run payload handed to a host shipper; the core only forwards it, never ships itself. */
export type FinishedRunShip = Parameters<NonNullable<RunManagerDeps["autoShip"]>>[0];
