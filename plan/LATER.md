# Runvo: other places to run

What C1 to C3 start from. Nothing here binds v1; each part is designed in full, and reviewed, when it begins. The interface that v1 already has is in [CONTRACTS.md](CONTRACTS.md), section 12.

## 1. Remote workers (C1)

- The worker opens one TLS connection to the app. Its key pair is made there; the one-time code only gets the public key accepted. Each enrolment has an id of its own (its *incarnation*), stored with every assignment.
- **A lost connection isn't an ending.** Steps go on up to their own limits, which run on the worker's clock. Nothing starts in their place. When the worker is back, it first gets all fences that arose meanwhile, and only then new work. A worker that the owner declared gone is retired for good: if it returns, it must stop everything and enrol anew.
- **What a worker may say.** Only things about executions given to it. Trust checks of code, "who am I" checks and publishing happen on the app's own worker. Archives from a worker are unpacked like files from a hostile step: limits, no links out, no special files. "Cut off this worker" lists every secret and login it has held, to be revoked.
- **Files:** besides the workspace, also the agent's session, the spool, outputs, and what a `lost` attempt left. They arrive under a hash and count only for the current epoch.
- **Logins** are never copied. A login and its lease live on one worker, until the holder is quiet and cleaned, never released by time alone. A step whose logins live on different workers is refused when saving.
- Secrets are written to a file in memory for the step, not into the container's stored settings.
- Workers and app may have different versions: the protocol has a number, the app supports the previous one, and an offline worker updates when it returns.

## 2. Machines on demand (C2)

- A provider plugin: `create`, `list`, `destroy`. The intent, with name and label, is journaled first and counts against the limits until it is settled. EC2 takes our id as its idempotency token. DigitalOcean allows two machines with one name, so after a lost reply all machines with the label are listed for several minutes; one is kept, the others destroyed. What was created with it (disks, addresses) is tracked too.
- A machine is destroyed only after its files are collected, or at a deadline, which records the loss.
- After a restore, machines of the original are listed for the owner; nothing is destroyed by itself.
- The provider's key never reaches a worker.

## 3. Kubernetes (C3)

- Bare pods with `restartPolicy: Never`, no Jobs, because creating is starting and a controller may start again. A name is unique only while the pod exists, so the grant, bound to the pod's own id, gives the guarantee. A small program of ours, put in place by an init container, asks for it.
- Shim and agent stay in **one** container, as in Docker, since the shim starts the CLI and must be able to end its processes.
- A pod that was deleted by force, or whose node vanished from the list, may still be running. It counts as quiet only when the node's machine is confirmed gone.
- Needs a cluster whose network rules are enforced; that is checked from inside each pod before the grant. Pods may only be created from our own template. The app is one replica with a disk that only one pod can hold.
