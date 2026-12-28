# Runvo on one cloud machine

Run Runvo on a single virtual machine in the cloud, private through Tailscale. This guide is for someone who has never used a server before. It covers what Runvo supports today: **scripts, schedules, secrets, and private repositories**.

If you already have Runvo on your computer, follow this guide up to [Install Docker](#install-docker), then jump to [Move from your computer](#move-from-your-computer).

## Which machine to pick

| Resource | Minimum | Recommended |
|---|---|---|
| Operating system | Ubuntu LTS or Debian (64-bit) | Ubuntu 24.04 LTS or Debian 12/13 |
| Memory | 2 GB | 4 GB |
| Local disk | 40 GB | 50 GB or more |
| CPU | 1 vCPU | 2 vCPU |

**Why these numbers:**

- **Memory:** Each script step defaults to 512 MB. The machine also runs four Runvo containers (`server`, `runner`, `proxy`, `tailscale`), Docker itself, and the image build during `./setup`. 2 GB fits light pipelines running one step at a time; 4 GB gives room for parallel steps and builds.
- **Disk:** Runvo's disk guard treats less than **20 GB** free (or 10% of the disk, whichever is smaller) as low and less than **5 GB** (or 3%) as an emergency, reserves **2 GB** as emergency ballast, and allows up to 20 GB per step. Add the OS, Docker images for Runvo, and the images your script steps pull.
- **Disk type:** Use a normal local disk attached to the machine. **Do not use network storage** (such as NFS or EFS): Runvo stores its state in SQLite, which needs a local disk.

## Create the machine

You can use any cloud provider that gives you a Linux virtual machine with Docker support. Pick the general options below (button names change over time):

1. **Operating system:** Ubuntu LTS or Debian (x86_64/amd64 or arm64).
2. **Region:** Closest to you.
3. **Size and disk:** At least 2 GB RAM (4 GB recommended) and a 40–50 GB local SSD.
4. **Sign-in method:** Create an SSH key on your computer (`ssh-keygen -t ed25519` if you do not have one) and paste the **public** key (`~/.ssh/id_ed25519.pub`) when creating the machine. Never share or upload the private key.
5. **Firewall / Security group:** Allow **inbound SSH (TCP port 22)** only. Leave every other inbound port closed. Allow outbound traffic so the machine can install updates, pull Docker images, reach Tailscale, and run steps that need the internet.

Provider notes:

- **DigitalOcean:** Create a Droplet with the options above. Attach a Cloud Firewall that allows only inbound TCP port 22 (SSH).
- **Hetzner Cloud:** Create a server with the options above. Attach a Firewall allowing only inbound TCP port 22 (SSH).
- **AWS EC2:** Launch an instance with an Ubuntu or Debian AMI and a gp3 root volume of 40–50 GB. Configure its Security Group to allow only inbound TCP port 22 (SSH). Note the login user for Ubuntu AMIs is usually `ubuntu` (on Debian AMIs it is `admin`).

After the machine starts, note its public IP address and connect from your computer:

```sh
ssh <user>@<server-ip>
```

Replace `<user>` (for example `root`, `ubuntu`, or `admin`) and `<server-ip>` with your machine's details.

## Update the system

On the cloud machine, install the latest security updates:

```sh
sudo apt-get update && sudo apt-get upgrade -y
```

If it asks you to restart after kernel updates, run `sudo reboot` and connect again over SSH.

## Set up the firewall

Nothing in Runvo needs an open inbound port on the internet:

- Your private web address comes from **Tailscale**, which runs in its own container and connects outward to Tailscale's network.
- Steps that need the internet go outward through Runvo's proxy.

Enable `ufw` on Ubuntu or Debian so only SSH can come in:

```sh
sudo apt-get install -y ufw
sudo ufw default deny incoming
sudo ufw default allow outgoing
sudo ufw allow OpenSSH
sudo ufw enable
```

> **Important about Docker and ufw:** When Docker publishes a container port to the host, Docker edits `iptables` rules directly, **bypassing `ufw`** (see [Docker's firewall documentation](https://docs.docker.com/engine/network/packet-filtering-firewalls/#docker-and-ufw)). Runvo protects against this by binding its web port to **`127.0.0.1` only** in `docker/compose.prod.yml` (never `0.0.0.0`), so it cannot be reached from the internet even without a firewall. Keep your cloud provider's firewall set to SSH only as a second layer of protection.

## Install Docker

Install Docker Engine and Docker Compose from Docker's official package repository (do not use older distro packages like `docker.io`):

- [Install Docker Engine on Ubuntu](https://docs.docker.com/engine/install/ubuntu/)
- [Install Docker Engine on Debian](https://docs.docker.com/engine/install/debian/)

Follow steps 1–3 on the page for your system (remove conflicting packages, add Docker's apt repository and GPG key, then install `docker-ce`, `docker-ce-cli`, `containerd.io`, `docker-buildx-plugin`, and `docker-compose-plugin`).

Verify Docker works:

```sh
sudo docker run --rm hello-world
```

To run `docker`, `./setup`, and `./start` without `sudo`, add your user to the `docker` group:

```sh
sudo usermod -aG docker "$USER"
```

Log out and connect over SSH again for the group change to take effect. Note that membership in the `docker` group grants root-equivalent access on the machine.

## Get Runvo and start it

1. Install `git` if it is not installed yet:

   ```sh
   sudo apt-get install -y git
   ```

2. Clone Runvo into a folder in your home directory:

   ```sh
   git clone https://github.com/highercomve/runvo.git runvo
   cd runvo
   ```

   Use the same address you got Runvo from. Without one, copy a fresh project folder with `scp -r`.

3. Set up Runvo (builds images, creates an installation id, picks a free local port and Tailscale name, and prepares volumes and databases):

   ```sh
   ./setup
   ```

   If setup is interrupted, run `./setup` again to finish it.

4. Start Runvo:

   ```sh
   ./start
   ```

   `./start` prints the local address (for example `http://localhost:8080`) and waits up to a minute for Tailscale to print its sign-in link.

## Open the first page before Tailscale works

Runvo only listens on `127.0.0.1` on the cloud machine. Before Tailscale is connected, open it from your computer using an **SSH tunnel**:

1. On **your computer**, run (using the port printed by `./start`, usually `8080`):

   ```sh
   ssh -L 8080:127.0.0.1:8080 <user>@<server-ip>
   ```

2. Keep that SSH window open. On the cloud machine, read your one-time setup code (valid for 15 minutes):

   ```sh
   ./start logs server
   ```

   If the code expires, run `./start stop`, then `./start` to get a new one.

3. Open `http://localhost:8080` in your computer's browser and enter the setup code to create your owner account.

## Connect Tailscale for private access

You need a free personal Tailscale account. Tailscale runs inside Runvo's own container, so you do not need to install it on the cloud machine itself.

1. Run `./start logs tailscale` (or use the links `./start` printed).
2. Open the **sign-in link** in your browser and approve the machine on your personal account.
3. Enable **Serve** using the link printed in the log (if prompted).
4. Open the Tailscale [DNS page](https://login.tailscale.com/admin/dns) and turn on **MagicDNS** and **HTTPS Certificates**.
   - Official docs: [MagicDNS](https://tailscale.com/kb/1081/magicdns), [Enabling HTTPS](https://tailscale.com/kb/1153/enabling-https), [Tailscale Serve](https://tailscale.com/kb/1242/tailscale-serve).
5. Install Tailscale on your computer and phone, sign in with the same account, and turn it on.
6. If Tailscale finished while you were still creating your owner account, run `./start` again on the cloud machine to enable the saved private address.
7. Open `https://runvo.<your-network>.ts.net` (or the exact address printed by `./start`). The first load can take a few seconds while Tailscale creates the certificate.
   - If you see `DNS_PROBE_FINISHED_NXDOMAIN`, confirm **MagicDNS** is on and Tailscale is switched on for your device. Toggle Tailscale off and on, or set Android's *Private DNS* to Automatic.

Once Tailscale works, you can close the SSH tunnel. Open **Recovery key** in the web app and save your recovery key somewhere outside this cloud machine.

## After a restart of the machine

All four Runvo services (`server`, `runner`, `proxy`, and `tailscale`) use `restart: unless-stopped` in `docker/compose.prod.yml`. Make sure Docker itself starts at boot:

```sh
sudo systemctl enable --now docker
```

When the cloud machine reboots, Docker starts Runvo back up automatically. If you explicitly ran `./start stop`, Docker leaves Runvo stopped until you run `./start` again.

## Move from your computer

Follow these steps to move an existing Runvo installation from your computer to the cloud machine.

1. **Make a backup on your computer** (works while Runvo is running or stopped):

   ```sh
   ./backup
   ```

   This writes a file like `backups/runvo-backup-<timestamp>.rvb` and tells you whether it is sealed. Make sure you have your **recovery key** ready.

2. **Copy the backup safely to the cloud machine** using `scp` (encrypted over SSH; never upload it to a public link or send it by email):

   ```sh
   scp backups/runvo-backup-<timestamp>.rvb <user>@<server-ip>:~/
   ```

3. **Restore into a fresh Runvo folder on the cloud machine.** Clone Runvo (or use a new copy of the folder that has never run `./setup`), then run:

   ```sh
   cd ~/runvo
   ./setup --from ~/runvo-backup-<timestamp>.rvb
   ```

   Enter your recovery key when asked. If the backup is unsealed, read the warning carefully before confirming.

4. **Start the restored copy:**

   ```sh
   ./start
   ```

   If Runvo on your computer uses the same port, the SSH tunnel can't open. Then set another one, such as `RUNVO_PORT=8090`, in `.runvo.env` on the cloud machine before `./start`, and use it in the tunnel and in the browser. The port must be the same in all three places.

   Connect using the SSH tunnel and/or Tailscale as described above. The restored copy starts in **standby**: it cannot start steps or schedules yet.

5. **Stop and fence the original installation on your computer.** Find `RUNVO_INSTALLATION` in your computer's `.runvo.env`, then run:

   ```sh
   ./setup stop <installation-id>
   ```

   If the original runner is stopped, `./setup stop` asks you to start it first so it can fence the installation before releasing its live claim.

6. **Go live on the cloud machine.** Sign in to the restored copy, open **Go live**, review any missed schedules (they will not run automatically) and switched-off secrets/connections, check *"I confirm that the original installation is off for good."*, and click **Go live**.

7. Delete the copied `.rvb` file from `~/` on the cloud machine once you confirm everything is working and backed up elsewhere.

### What comes along and what you must do again

| Comes along in the backup | Must be entered or signed in again |
|---|---|
| Projects, pipelines, and run history | **Web app login** (owner account comes along, active sessions do not) |
| Schedules (their on/off switches stay; missed runs do not fire) | **CLI API keys** (create new keys under **Keys** and run `runvo connect` with the new address) |
| Artifacts, published files, and logs up to the backup | **Tailscale** (sign in again; the machine gets a new Tailscale node) |
| Encrypted secrets and connections (only with the recovery key; they come back switched off for review) | **Secrets and connections**, if you restored **without** the recovery key |
| | **Step workspaces** (not included in backups) |

## Updates

See [Update](../README.md#update) in the README.

## Keep backups somewhere else

A backup stored only on the cloud machine is lost if the machine or disk is deleted. Periodically run `./backup` on the cloud machine and copy the file off it over SSH:

```sh
scp <user>@<server-ip>:~/runvo/backups/runvo-backup-<timestamp>.rvb ./
```

Keep your **recovery key** in a separate place from your backup files (for example, your password manager).

## What a powered-off machine still costs

At DigitalOcean and Hetzner a machine that is switched off costs the same as a running one, until you **delete** it. At EC2 a stopped machine costs only its disk and a reserved address, until you **terminate** it. Check the current prices of your provider. Set a spending alert at your cloud provider so there are no surprises.

## Remove everything

1. Stop Runvo on the cloud machine:

   ```sh
   cd ~/runvo
   ./start stop
   ```

2. Take a final backup and copy it off the machine if you want to keep your data.
3. **Delete/terminate the machine** at your cloud provider, along with any extra disks, snapshots, or provider backups you no longer need.
4. Open the Tailscale admin console and **remove** the Runvo machine from your network.
