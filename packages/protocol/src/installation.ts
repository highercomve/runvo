// The id of this installation and its markers (CONTRACTS 1). Made by `./setup`, compared by server and runner at every start.
import type { Result } from "@runvo/core";

export type VolumeName = "app" | "runner" | "files" | "run";
export interface Installation {
  /** The id beside the compose file, handed to each program as `RUNVO_INSTALLATION`. */
  id: string;
  /** Compares the marker in a volume. Where it doesn't fit, nothing is written, not even a lock file. */
  check(volume: VolumeName, folder: string): Promise<Result<null>>;
  /** Holds the volume for this process until it ends. */
  hold(volume: VolumeName, folder: string): Promise<Result<null>>;
  /** Only `./setup`, and only into an empty volume. */
  mark(volume: VolumeName, folder: string): Promise<Result<null>>;
}
export type OpenInstallation = (id: string) => Installation;
