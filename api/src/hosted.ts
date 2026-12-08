import type { FastifyRequest } from 'fastify';

// Hooks between the hosted plans (api/src/fuel) and the rest of the API. With hosted plans off (self-hosted
// installs) every hook keeps today's behaviour: install-wide limits, no metering, no fuel.

export interface ProjectSpec { cpus: number; memoryMb: number; diskMb: number }
export interface DbSpec { memoryMb: number; diskMb: number }

/** The fuel tank behind a project or a run is empty. `link`: where to sign in, top up or upgrade. */
export class FuelEmptyError extends Error {
  constructor(message: string, public link = '/api/account') { super(message); }
}

export const hosted = {
  on: false,
  /** Size and disk of a project that belongs to a signed-in account; null: the install's defaults. */
  projectSpec: (_ws: string): ProjectSpec | null => null,
  /** The disk quota was set to this size (so it is not set again at every start). */
  diskApplied: (_ws: string, _mb: number): void => {},
  /** Disk quota last applied to the project, if known. */
  diskOf: (_ws: string): number | null => null,
  /** Memory and disk of each database of a project; null: the install's defaults. */
  dbSpec: (_ws: string): DbSpec | null => null,
  /** Idle limit of a project, given the install's current (load-based) one. */
  idleMs: (_ws: string, loadMs: number): number => loadMs,
  /** A paid project keeps its slot while others wait in line (it sleeps after its plan's delay only). */
  keepsSlot: (_ws: string): boolean => false,
  /** Throws FuelEmptyError when the project's tank is empty. */
  startGate: (_ws: string): void => {},
  /** The signed-in KmerHosting account of a request, if any. */
  accountOf: (_req: FastifyRequest): string | null => null,
  /** The account a project belongs to (signed-in owner), if any. */
  projectAccount: (_ws: string): string | null => null,
  /** Limits of a signed-in account: kept and running projects. Null when not signed in. */
  accountLimits: (_account: string): { kept: number; running: number; keptNow: number; plan: string } | null => null,
  /** A new project was made: attach it to the signed-in account. */
  onCreated: (_req: FastifyRequest, _ws: string): void => {},
  /** Before a snippet run or a one-shot terminal command: throws FuelEmptyError when the tank is empty. */
  runGate: (_req: FastifyRequest): void => {},
  /** After a run: CPU time and wall time (ms) as Piston measured them. */
  chargeRun: (_req: FastifyRequest, _cpuMs: number, _wallMs: number): void => {},
  /** Bytes a project's preview sent to a visitor. */
  previewBytes: (_ws: string, _n: number): void => {},
  /** Why a project was last stopped by the plans (empty tank), for the editor. */
  stoppedFor: (_ws: string): string | null => null,
};
