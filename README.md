# RabbitHop

One web interface for every Docker host you run. Install the agent on each server or VM, and the controller shows all hosts, compose projects and containers in one place, live.

```
  browser  ->  controller (web UI, API, database)  <-  outbound WebSocket  <-  agent on host 1  ->  Docker or Podman socket
                                                   <-  outbound WebSocket  <-  agent on host 2  ->  Docker or Podman socket
                                                   <-  ...
```

Agents connect out to the controller, so hosts behind NAT work and no agent port is opened. The controller keeps the accounts, the hosts, the stacks and the audit log. Agents keep their own credentials, the stack folders and the firewall rules of their host.

## Features

**Hosts and containers**

- Every host, compose project and container in one tree, with live state on every page
- Hosts join with a one time command (`curl ... | sudo sh`) that installs the agent as a systemd service
- Docker and Podman, rootful or rootless, detected on their own
- Start, stop, restart and remove containers, follow their logs live
- Open a shell in a running container from the browser, with every session in the audit log
- List and install operating system updates and reboot hosts
- Container details: health, restarts, image, ports with their bind address, mounts, networks and environment variable names (never their values)
- Published ports marked public or local, and every program listening on the host
- An activity menu in the header with every backup, restore, transfer, deploy and update that is running, with its progress, speed and time left, and a message when one finishes
- Network checks: how each agent reaches the controller and the internet (DNS, Docker Hub, GitHub), and a grid of the direct paths between agents with their round trip and speed

**Monitoring**

- CPU, memory, load, network, disk I/O and filesystems for every host and container, sampled every 10 seconds
- Disk space history for every filesystem of a host, with history and alerts switched per filesystem
- An estimate of when each filesystem fills up, from the growth of the last week
- History charts from 1 hour to 1 year: drag to zoom in, pan, open any chart full screen, and a zoomed window loads at the finest detail still stored
- Zooming into a container's chart shows that container's logs from the same window, read on demand from the host, with a filter and a download as a .log file
- A zoomed view lives in the page address, so it can be shared, bookmarked or reloaded
- Image, container, volume and build cache sizes
- Every disk of a host and what uses it, SMART health of NVMe, SATA and SAS drives, and Linux software RAID state with live rebuild progress
- Create RAID 0, 1, 5, 6 and 10 arrays from free disks, replace disks, add spares, run checks, import existing arrays and delete them again, with serial number and authenticator confirmation
- Share folders over SMB and NFS with their own users and passwords, see who is connected, and turn a share into a backup destination for other hosts
- Time Machine backups for Macs and a recycle bin on SMB shares, and a file browser to list, upload, download, rename and delete files in a share
- Weekly and monthly SMART self-tests and spin-down of idle hard drives
- UPS support over the network (NUT, such as UniFi UPS): each host shuts itself down cleanly at its own battery limits, with charge, runtime and load history, a log of power cuts and a hint when the battery wears
- Network traffic in bits per second (Mbps) like internet providers advertise it, or bytes per second, chosen per user

**Compose stacks**

- Write the compose file and .env in the browser, with checks while you type
- Every save is a version with a diff, and any old version can be restored
- Deploy, start, stop, restart, pull and take down with live output
- Deploys wait for healthchecks and fail when a container is unhealthy, crashes or keeps restarting
- Projects already running on a host can be adopted where they are
- A service can run on a cron schedule instead of staying up, for backup and sync jobs, with its output, result and an alert when it fails

**Image updates**

- New builds of `:latest` and newer versions of pinned tags such as `4.5.1`, found without using Docker Hub's pull limit
- Updates change only the image line of the compose file, so comments and formatting stay
- Automatic rollback when the new version does not become healthy
- A policy per service, with optional automatic patch or minor updates

**Backups and transfers**

- Named volumes, folders, stack files, live SQLite snapshots and PostgreSQL, MariaDB, MySQL and MongoDB dumps
- Encrypted on the host before upload, to S3 compatible storage, a local folder, SMB or NFS
- A schedule and retention per stack, with verify and restore
- Incremental, encrypted backups of whole SMB and NFS shares to S3 (AWS, Cloudflare R2, Backblaze B2, Wasabi), SMB, NFS or a folder: only changed files are read and uploaded, and identical data is stored once
- A recovery key that decrypts backups without the controller
- Moving a stack to another host in one step, with its volumes, its folders on the host and its backup plan, directly between the hosts with a short stop or through a backup

**Firewall**

- Rules for the host and for published container ports, picked from menus or written one per line
- SSH limited to the addresses you list, and to a number of new connections a minute from one address
- A preview of what every port gets before anything is applied
- Changes undo themselves after 90 seconds unless you keep them, so a mistake cannot lock you out
- Its own nftables table, which works next to Docker, Podman, ufw and firewalld

**Alerts**

- Offline hosts, high CPU or memory, full filesystems and ones that will fill up within days, degraded or rebuilding RAID and mismatches found by a check, failing drives and failed self-tests, a UPS on battery, unhealthy or crashed containers, failed backups, deploys and scheduled runs, new image versions
- Sent to ntfy, Discord, email or a signed webhook
- CPU, memory and container alerts link to the charts and logs zoomed to five minutes before the trouble started until five minutes after the alert fired

**Settings per user**

- Light, dark or system theme, your own time zone and a 12 or 24 hour clock
- Network traffic in bits or bytes per second, and sizes as GB (1024), GiB or decimal GB
- The range charts open on

**Security**

- Mandatory authenticator codes, a guarded first run setup and an audit log of every action
- Accounts for other people with three roles (admin, operator, viewer), limited to all hosts or only some, set up through a one time invite link
- Change your password or move to a new authenticator app, and sign out other browsers
- Agents connect out to the controller, so no port is opened on the hosts
- Secrets and .env files encrypted at rest

## Requirements

- Bun 1.5.0 to build or run from source. Released Linux executables do not need Bun
- Hosts: Linux with systemd and Docker or Podman. For Podman enable its API socket first: `systemctl enable --now podman.socket`
- For the firewall: the `nft` tool (package `nftables`), installed on current Debian, Ubuntu, Fedora and RHEL servers
- For drive health: `smartctl` from the `smartmontools` package on each agent host. RAID status comes from the kernel and the disk list from `lsblk`, both already there
- For creating RAID arrays: `mdadm` and `gdisk`, plus `xfsprogs` for XFS
- For shares: `samba` for SMB and `nfs-kernel-server` for NFS
- The controller needs one address both browsers and agents can reach, ideally HTTPS behind a reverse proxy

## Install

Run this on the server that should host the controller:

```bash
curl -fsSL https://github.com/Rabbit-Company/RabbitHop/releases/latest/download/install.sh | sudo sh
```

The script picks the build for x86_64 or ARM64, checks the download against its checksum and installs the controller as a systemd service. It asks for the address browsers and agents will use, then prints the link and the setup token to finish in the browser: choose a username and password and scan the code with an authenticator app. No Bun or Docker is needed.

- Use `https://your.domain` when a reverse proxy serves RabbitHop. The controller then listens on `127.0.0.1:3000` for the proxy. With a plain `http://` address it listens on port 3000 of every interface.
- Skip the question with `curl ... | sudo DOMAIN=https://docker.example.com sh`. Install a given release with `VERSION=v0.1.0`.
- Run the same command again to update. Your settings are kept.
- Remove it with `curl ... | sudo sh -s -- --uninstall`. Settings and data stay until you delete them.

Settings live in `/etc/rabbithop/controller.env`, all of them listed in `.env.example`. The database and the encryption key live in `/var/lib/rabbithop`, so back up that folder. Logs: `journalctl -u rabbithop-controller`.

`TZ` sets the time zone of backup schedules and job output, and the default time zone of the pages. Each user can pick another in Settings. The installer takes it from the system.

### With Docker

```bash
docker compose up -d --build
docker compose logs controller | grep "setup token"
```

Set `DOMAIN` and `TZ` in `docker-compose.yml` first.

### From source

Use Bun 1.5.0.

```bash
bun install
bun run dev        # http://localhost:3000, data in data/controller.sqlite
```

The first start prints a setup token in the log. Open `/setup` and enter it.

## Adding a host

1. Click Add host, give it a name.
2. Run the command shown on the server as root. It downloads the agent binary from the controller, enrolls with the one time token and starts the `rabbithop-agent` service.
3. The page switches to the host as soon as the agent connects.

The token works once and expires after an hour. To move an agent to a reinstalled machine, open the host's settings and create a new join command.

Running the agent from a source checkout instead:

```bash
bun run agent enroll --url https://docker.example.com --token dmj_...
bun run agent
```

The agent finds the socket at `/var/run/docker.sock`, `/run/podman/podman.sock` or the rootless Podman socket of the user running it. `CONTAINER_SOCKET` overrides that. Its credentials live in `/etc/rabbithop/agent.json` (mode 600) when run as root.

If the controller uses a certificate from a private CA, point the agent at it with `NODE_EXTRA_CA_CERTS=/path/to/ca.pem`.

## Upgrading

Update the controller first, then the agents. An agent older than the controller keeps working, but features that need the new agent stay unavailable until it is updated. The release notes say when agents need an update.

### Controller

Back up `/var/lib/rabbithop`, or the `data` volume with Docker, before you update. Database changes run on their own when the new version starts.

The controller asks GitHub for the latest release every `UPDATE_CHECK_HOURS`. When a newer one is out, the Updates page shows it with the release notes and the command for how this controller was installed, the footer of every page says so, and the "RabbitHop update available" alert fires once. It never installs anything on its own. Set `CONTROLLER_UPDATE_CHECK=false` to turn the check off.

- **Installed with the script:** run the install command again. It installs the latest release and keeps your settings. Add `VERSION=v1.4.0` to pick a release.
- **With Docker:** `git pull`, then `docker compose up -d --build`. The `data` volume is kept.
- **From source:** `git pull`, `bun install`, then restart it.

The controller carries the agent binaries of its own version, so once it is updated the agents can fetch the new one from it.

### Agents

Hosts whose agent is older than the controller say "agent update available" on the Datacenter page. Their Settings tab has an **Update agent** button: the agent downloads the controller's build for its architecture, checks it against the controller's SHA-256 and that it starts and reports the right version, replaces itself and restarts. The host is offline for a few seconds and containers keep running. The agent waits while a deploy, backup, restore or system upgrade runs on the host.

Agents before 0.3.0 cannot update themselves, and neither can an agent that runs outside the installed service. Update those once with this command on the host, the same for every host:

```bash
curl -fsSL https://docker.example.com/install.sh | sudo sh -s -- --update
```

It downloads the agent of the controller's version for the host's architecture, replaces the binary and restarts the service. The host keeps its enrollment, so no join command is needed.

An agent run from a source checkout updates with `git pull` and a restart of `bun run agent`.

### From DockerManager

RabbitHop was called DockerManager before. Update the controller with the new install command, `curl -fsSL https://github.com/Rabbit-Company/RabbitHop/releases/latest/download/install.sh | sudo sh`: it stops the `dockermanager-controller` service, moves its settings to `/etc/rabbithop` and its data to `/var/lib/rabbithop`, and runs `rabbithop-controller` in its place. Then run the `--update` command above on each host. It moves the agent's enrollment from `/etc/dockermanager` to `/etc/rabbithop` and replaces the `dockermanager-agent` service with `rabbithop-agent`. Stacks stay in `/opt/dockermanager/stacks`, because their compose files and bind mounts use that path, and backups made before keep working. An agent updated with the **Update agent** button runs the new version under its old service name until the command is run.

## Metrics

The agent samples every 10 seconds, also while the controller is unreachable. It keeps up to two hours of samples and sends them when it reconnects.

- Containers are read from their cgroup v2 files and network namespace in `/proc`, which is cheap even with many containers. On cgroup v1 hosts the agent falls back to the engine's stats endpoint.
- Host traffic counts physical interfaces only, so bridge and veth traffic is not counted twice. Disk traffic counts whole disks, not partitions, LVM or RAID devices.
- Filesystems are real ones (ext4, xfs, btrfs, zfs, NFS, SMB and the like), once per device, at their shortest mount point. Mounts inside `/var/lib/docker` and `/var/lib/containers` are left out, but a separate partition at `/var/lib/docker`, `/var/lib/containers` or `/var/lib/containers/storage` is kept. The SMB and NFS shares the agent mounts for a backup are not counted as part of the host.
- The host's Metrics tab charts the share of each filesystem in use, one line each for up to six filesystems. The table lists all of them. On the host's Settings tab, each filesystem can stop keeping history or stop raising the "Filesystem almost full" and "Filesystem fills up soon" alerts. History already recorded stays until it ages out.
- The Filesystems list on the Storage tab says when each filesystem fills up at its current growth, like "Full in about 12 days at 4 GB a day". The estimate is a straight line through the minute averages of the last 7 days. It starts after an hour of history and says how much it is based on, so an estimate from a few hours reads as a first guess. The controller works it out every 10 minutes in the background, one query per host, so pages and alert checks only read the result.
- Container CPU is shown as a share of the whole host, like the host itself. 100% means every core is busy.
- History is keyed by container name, so it continues when compose recreates a container.
- Network traffic shows in bits per second by default, counted in steps of 1000 like line speeds, so 125 KB/s reads 1 Mbps. Disk traffic stays in bytes per second. Each user can switch network traffic to bytes per second in Settings.

The controller keeps raw samples for 24 hours, minute averages for 14 days and hourly averages for a year. Each average also keeps the peak. Change this with `METRICS_RAW_HOURS`, `METRICS_MINUTE_DAYS` and `METRICS_HOUR_DAYS`. With 50 containers per host, raw samples take about 430,000 rows per host per day.

## Storage health

The Storage tab of a host shows:

- **Disks:** every whole disk with its size, model, serial and stable `/dev/disk/by-id` name, marked as system (it holds `/`, `/boot`, the EFI partition or swap, also through RAID, LVM or encryption), in use (with what uses it) or free.
- **Software RAID:** each Linux MD array with its level, size, members and their roles (spare, faulty), and the progress, speed and time left of a running sync, rebuild or check. While one runs, the agent reads the progress every 15 seconds.
- **NVMe drives:** SMART health, temperature, spare capacity, rated life used, media errors, lifetime writes and power-on hours.
- **SATA and SAS drives:** SMART health, reallocated, pending and uncorrectable sectors, temperature, power-on hours and, for SSDs that report it, rated life used. A spun-down hard drive is left asleep and shows its last reading. Virtual disks and USB bridges without SMART are marked as such, not as faults.

The agent checks every five minutes. The Alerts page can notify you when a mirror is degraded, SMART reports trouble (pending or uncorrectable sectors on SATA and SAS), a drive fails its self-test, SSD wear reaches 90% or health cannot be read. Install `smartmontools` on each host and run the agent as root to read the drives. SMART data helps identify trouble but cannot predict every failure, so keep separate backups.

### Drive care

**Drive care** in a host's Settings tab, for admins:

- **SMART self-tests:** off by default. Turned on, the controller starts a long self-test of each drive every 4 weeks and a short one in the weeks between, between 1 and 5 at night (the controller's time), never while a RAID array resyncs, rebuilds or checks. The drive keeps working during the test; a long one on a large hard drive takes hours. The Storage tab shows each drive's last result and the progress of a running test, and the **Drive self-test failed** alert fires when the newest test found a fault.
- **Spin-down:** hard drives spin down after 10, 20, 30, 60 or 120 idle minutes, set with `hdparm -S` on spinning SATA and SAS drives only, not SSDs or USB disks. Drives forget the timer when they lose power, so the agent sets it again after a start and on drives it sees for the first time. Install `hdparm` on the host. Anything that reads the disks wakes them, and some drives, like many WD Red, ignore the timer. Setting it back to Never resets drives RabbitHop set before.

### UPS

The **UPS** page lists every UPS with its state, battery charge, runtime left and load. Each UPS is read from a NUT server on the network (port 3493), such as a UniFi UPS, a NAS or a Raspberry Pi with the UPS on USB, or NUT on one of your hosts. Leave the UPS name empty to take the first one the server serves. A username and password are only needed when the server asks for them; they are stored encrypted.

In each host's Settings tab, **Power** picks the UPS that powers the host and when it shuts down on battery, at whichever comes first:

- battery charge at or below a percentage (30% by default),
- runtime left at or below some minutes (5 by default),
- minutes on battery (off by default),
- or always when the UPS reports a low battery or its NUT server forces a shutdown.

Each UPS has its own page with charts of battery charge, runtime left and load from 1 hour to 1 year, with the time on battery shaded, and a log of power cuts: when each started, how long it lasted, the lowest charge and runtime left, and which hosts began to shut down. The controller stores a sample a minute for a month and hourly ones for a year, and records cuts only while it runs; one that took the controller down ends at its last reading. After about 2.5 months of history the page compares the runtime the UPS promises at full charge and the same load with its first weeks, and says when it dropped by a fifth or more, a sign of a wearing battery. The UPS's own estimate is a model, so treat it as a hint. While any UPS runs on battery, the dashboard says so at the top.

The agent reads the UPS itself every 5 seconds, so a host shuts down on time even while the controller is down or runs on a host that is already off. It needs two readings in a row past a limit, then waits 30 seconds in case the power comes back, then runs `systemctl poweroff`. If it loses the UPS during those 30 seconds, it shuts down anyway, as the network may have gone with the power. Give hosts that others depend on, such as a NAS, lower limits so they go last. Nothing powers back on by itself; set each host's BIOS to turn on after a power loss. Nothing has to be installed on the hosts.

### Browsing files

**Files** on a share opens a file browser for admins: list folders, download files, upload files (up to 16 GiB each, streamed through the controller in 1 MiB pieces), create folders, rename and delete. It stays inside the share's folder: the agent resolves every path and refuses ones that lead out of the share, including through symbolic links, and works only while the share's filesystem is mounted. New files and folders belong to the share's owner. An upload never replaces an existing file. With a recycle bin, deleted files go to `.recycle/rabbithop`, keeping their folders. Every change and download is in the audit log.

### Creating and deleting RAID arrays

RabbitHop can create Linux software RAID arrays (mdadm) from free disks and delete them again. It is off for every host until an admin turns on **Disk management** in the host's Settings tab, which asks for a code from the authenticator app.

- **Levels:** RAID 1, 5, 6, 10 and 0, formatted as ext4 or XFS and mounted at a folder you pick, `/srv/<name>` by default.
- **Free disks only:** a disk with partitions, a filesystem, an array, LVM or a mount is never offered, and neither is any disk the running system uses. The agent reads the disks again right before it changes anything and stops when a disk is not the one that was picked, by serial and size.
- **Confirmation:** you type the last four characters of each disk's serial number, as printed on its label, and a code from the authenticator app.
- **What it does:** wipes each disk and gives it one partition, leaving 100 MiB free at the end so a slightly smaller replacement disk still fits. It then creates the array with a write-intent bitmap, makes the filesystem and mounts it. It adds the array to `/etc/fstab` with `nofail`, so a missing array never stops the host from booting, adds it to `mdadm.conf` and updates the boot image. Previous versions of both files are kept next to them with `.rabbithop-backup` at the end. If a step fails, the agent undoes everything, because the disks were empty before.
- **Deleting:** unmounts the array, stops it, wipes its members and removes its lines from `/etc/fstab` and `mdadm.conf`. You type the array's name and an authenticator code. An array that holds the running system, or has LVM or encryption on top, cannot be deleted from here.
- **Replacing a disk:** each array has its own page, opened with Manage on the Storage tab, listing members as working, rebuilding, spare or faulty. Replace a working member and the new disk is filled while the old one keeps working, so the array never loses redundancy (`mdadm --replace`). Afterwards the old member shows as faulty and can be removed. Replace a faulty member and it is taken out, and the array rebuilds onto the new disk. The new disk gets the same partitions as a working member's disk, and only free disks large enough are offered.
- **Spares and missing members:** add a free disk to a degraded array to rebuild it at once, or to a healthy one to keep it as a spare that the array rebuilds onto by itself when a member fails. Faulty and spare members can be removed; their RAID signature is wiped, so the disk shows as free again.
- **Checks:** start or stop a check of an array, which reads every block and counts mismatches. The Storage tab shows when the last one finished and what it found, also for the monthly check Debian's mdadm package runs. A rebuild is never interrupted.
- **Importing:** after reinstalling a host, or for an array made by hand, the Storage tab lists arrays that would not come back after a reboot: ones found on the disks but not running, ones not mounted, and ones missing from `/etc/fstab` or `mdadm.conf`. Import starts the array if needed, mounts it at the folder it had before (when RabbitHop made it) or one you pick, and adds what is missing to both files. An array that is mounted already stays where it is. The array needs an ext4, XFS, Btrfs or F2FS filesystem, and an array of the running system is never touched.
- **Not handled here:** disks that hold partitions of several arrays or of the system, such as a mirror made by the Debian installer. Their layout is not copied from here, so replace those by hand with `sgdisk` and `mdadm`.
- **Trying it out:** `tests/manual/vm-disks.sh` makes blank disks for a throwaway VM and, inside it, fails members, makes a check find mismatches and makes an array look like one from before a reinstall, with a walk through every step. It refuses to change disks without `DM_DISPOSABLE=1`. It also tests shares from inside the VM: it writes a file over SMB and over NFS and shows who owns it on disk, and it shows the NFS versions the server runs.

### Sharing folders over SMB and NFS

The Shares tab of a host offers its folders to other computers: over SMB for Windows, macOS and Linux, and over NFS for Linux. It is off for every host until an admin turns on **File sharing** in the host's Settings tab, which asks for a code from the authenticator app. RabbitHop installs nothing; install `samba` and `nfs-kernel-server` on the host first, and the Shares tab says which one is missing.

- **Share users:** names and passwords for SMB, kept encrypted in the controller's database. The agent makes a Linux account for each that cannot sign in to the host, and sets its Samba password. Removing a user deletes only accounts RabbitHop made.
- **Shares:** a name, a folder, and who may use it: share users with read or read and write access over SMB, and addresses, networks or host names over NFS, read only or not. A missing folder is made. NFS has no passwords, so list only machines you trust.
- **macOS over NFS:** macOS connects from ports above 1023, which the NFS server refuses by default. Turn on **Allow clients on any port** for the share (`insecure` in the export), or mount with `-o resvport` on the Mac.
- **One owner:** every share has an owner, a regular Linux user of the host. Files written over SMB or NFS belong to that user, whoever connects, so containers running as the same user (often id 1000) can use them.
- **Arrays that did not mount:** each share remembers the filesystem its folder is on. While that array or disk is not mounted, Samba refuses connections to the share and the NFS server does not export it, also right after a boot before the agent runs. Files never land on the system disk and clients never see an empty folder.
- **Folder owner:** when an existing folder belongs to another user than the share's owner, writes through the share fail. The Shares tab says so, and **Give to** the owner hands the folder and everything in it to the share's owner (`chown -R`, which never follows symbolic links out of the folder). It runs on in the background, so a big folder does not hold up the page. Use it too after changing a share's owner, as files already there keep their old owner.
- **NFS versions:** NFSv4 (4.0, 4.1 and 4.2) by default, which needs only port 2049. Turn on NFSv3 for clients that need it, such as Windows and some media players. Linux sets versions for its whole NFS server, not per share, so the choice is per host and also covers exports made by hand; it is written to `nfs.conf` with `nfsconf` (a copy of the previous file is kept) once RabbitHop exports something. Clients of different versions can use the same folder safely, because the kernel keeps their locks in one place.
- **What it changes on the host:** `/etc/samba/rabbithop.conf`, included from `smb.conf` (a copy of the previous `smb.conf` is kept with `.rabbithop-backup` at the end), and `/etc/exports.d/rabbithop.exports`. Samba checks the new settings with `testparm` first; when it or `exportfs` refuses them, the previous files are put back. Shares added by hand elsewhere in those files are left alone.
- **Out of date:** the controller keeps the whole setup, so after a reinstall, or a change the host refused, the Shares tab says the host does not have the latest settings and offers to apply them again.
- **Firewall:** when RabbitHop manages the host's firewall and it drops port 445 (SMB), 2049 (NFS) or, with NFSv3 on, 111, the Shares tab says so.
- **Connecting:** **Connect** on a share shows what to type on other computers, with the server, share, user and NFS version filled in: the Windows Explorer address and `net use`, the macOS Finder address and NFS mount, Linux mount commands with the packages they need, `/etc/fstab` lines (with `nofail`, `_netdev` and `x-systemd.automount`, so a client still boots when the NAS is away) and a Docker Compose volume. Passwords are never shown; the commands have a placeholder for them.
- **Time Machine:** turn on **Time Machine** for an SMB share and Macs can back up to it, optionally up to a size limit. It uses Samba's `fruit` module. Macs find the share by themselves when `avahi-daemon` runs on the host; the Shares tab warns when it does not. **Connect** shows the `tmutil` command too.
- **Recycle bin:** turn on **Recycle bin** for an SMB share and files deleted over SMB go to `.recycle/<user>` in the share, keeping their folders, instead of being gone. The agent removes files older than the days you pick (30 by default) every 6 hours. NFS clients delete for good.
- **Connected now:** who is connected to which SMB share, from `smbstatus`.
- **Backups:** **Use for backups** on a share adds a backup destination for it, so other hosts can back up to this one. Over SMB it connects as a share user with write access. Over NFS it adds the hosts that will back up to the share's clients (their names are filled in, and can be changed to addresses) and mounts with the newest NFS version the host offers. An NFS share has to allow writing.
- **Needs:** the agent running as root, and the packages `mdadm` and `gdisk`, plus `xfsprogs` for XFS. The Storage tab says what is missing.
- Every change is in the audit log. The output of each run streams to the browser and the last one is kept until the controller restarts.

## Container console

The Console button of a running container opens a terminal in the browser. The agent starts bash, ash or sh, whichever the image has, as the container's default user, through the same exec API `docker exec -it` uses. Images without a shell, such as distroless ones, say so and end.

The Images tab offers **Remove** for images that no container uses, including untagged images. The agent checks all containers again before deletion and asks Docker or Podman to remove the image without force. An image used by a stopped container is kept too. The engine may refuse removal when another image or build still needs it.

- Only the browser that opened a console can type into it
- Opening and closing are recorded in the audit log, with how long the session lasted
- A session closes after 30 minutes without input, and at most 10 can be open on a host
- Closing the tab or losing the connection ends the shell

## System updates

The System tab of a host lists operating system packages that can be upgraded, with security updates first on apt hosts. The agent looks every six hours without changing anything; Check now refreshes the package lists first. Upgrade all installs everything without prompts (apt keeps your changed config files), and the output streams to the browser. Hosts with updates or a pending reboot also show on the Updates page.

- Supported: apt, dnf, yum, zypper, pacman (`checkupdates` from `pacman-contrib` is used when installed) and apk
- Upgrades run in their own systemd unit, `rabbithop-system-upgrade`, so a restart of the agent or of Docker during the upgrade does not cut it off. Its output is also kept in `/var/log/rabbithop/system-upgrade.log`
- The tab says when a reboot is needed (Debian and Ubuntu's `/var/run/reboot-required`, `needs-restarting -r`, `zypper needs-rebooting`, or a replaced kernel) and has a Reboot button that asks first
- Upgrading and rebooting need the agent to run as root, as the installed service does

## Stacks

A stack is a compose project the controller manages. Each save of the compose file or the .env file creates a new version, and a deploy sends the current version to the agent, which:

1. writes `compose.yaml` and `.env` (mode 600) to `/opt/rabbithop/stacks/<name>/`, or for an adopted stack back to the folder it came from,
2. runs `docker compose config --quiet`, the full check,
3. runs `docker compose up --detach --remove-orphans`.

The output streams to the browser and is kept with the deploy. The agent uses Docker Compose v2, `podman compose` or the old `docker-compose`, whichever it finds first, against the same socket it reads containers from. A run keeps going if the controller connection drops.

The editor checks the file while you type: valid YAML, a services map, an image or build for every service, port mappings, and volumes, networks and services that are used but not declared. "Check on host" runs `compose config` on the host without changing anything.

.env contents are encrypted on the controller with AES-256-GCM. The key is `SECRETS_KEY`, or a key created in `data/secret.key` on first use. Back it up with the database, because the stack .env files cannot be read without it. Diffs show which keys changed, never values.

Projects started by hand appear under "Running projects not managed here" on the Stacks tab. Adopting one works when it uses a single compose file, because the agent finds the file through the labels compose puts on its containers. Removing a stack can take it down first and, for stacks the controller created, delete their folder. Adopted folders are never deleted.

### Scheduled runs

A service that does a job and exits, such as an rclone sync or a database export, can run on a schedule instead of from the host's crontab. Open the stack, choose **Schedule**, pick the service, a schedule and a time limit. The controller checks for due runs on every minute boundary with Bun's cron, in its time zone, and the agent runs:

```sh
docker compose run --rm -T --name <stack>-<service>-run-<id> <service>
# or <stack>-run-<id> when the service has the stack's name
```

Each run is kept like a deploy, with its output, result and time taken, and shows under the stack's recent runs and history. **Run now** starts one by hand. A run still going after its time limit is stopped, its container removed, and it counts as failed. A failed run raises the Scheduled run failed alert. A run that is due while the host is offline or another job of the stack runs starts once they are free, once rather than for every missed time. Runs and deploys of one stack never overlap.

With **Only run it on this schedule or by hand**, the default, deploys and updates leave the service out with `up --scale <service>=0`, so a deploy does not start an extra run. A stack whose only service runs on a schedule shows "Runs on a schedule" rather than "Down", and other stacks with a schedule are marked "scheduled" in the host's stack list. A transfer moves the schedule to the new copy. Scheduled runs need agent 0.5.0 or newer.

## Image updates

Every few hours (`UPDATE_CHECK_HOURS`, default 6) the controller asks the registries about every image the stacks use, once per image for all hosts:

- the digest the tag points to now, with a HEAD request that does not count against Docker Hub's pull limit, which shows a new build of `:latest` or of a tag that was pushed again,
- the repository's tags, to find newer versions of the same shape. `4.5.1-alpine` only moves to `x.y.z-alpine`, `17.2` to `17.x` or `18.x`, and release candidates and betas are skipped unless the current tag is one.

Each service has a policy for which updates to offer (patch, minor, all, or none, default minor) and can apply patch or minor updates on its own. An update changes only the image line of the compose file, so comments and formatting stay, saves that as a new version and deploys it with a pull first. When the containers do not run and pass their healthchecks within `HEALTH_TIMEOUT_SECONDS` (default 120), the version that ran before is saved again and deployed. Updates wait while a stack has saved changes that are not deployed.

Private registries need a login under Updates, Registry logins. The password or token is stored encrypted like .env files. Registries reached over plain HTTP are listed in `REGISTRY_INSECURE`.

Registries that need no login work as they are, also when their token service lives elsewhere, as for lscr.io. A stored login is only sent to the registry itself, to Docker Hub's auth service, to ghcr.io for lscr.io, to gitlab.com for registry.gitlab.com, or to an HTTPS origin listed in `REGISTRY_AUTH_REALMS` as `registry.example.com=https://auth.example.com`. When a check fails with "untrusted authentication origin", the message names the origin to add.

## Backups

A backup holds the items chosen for a stack: its named volumes, bind mounted folders and files, its compose file and .env, local Compose inputs (such as `env_file`, build contexts, configs, secrets, included files and extended files), live SQLite snapshots found inside those mounts, and dumps of PostgreSQL, MariaDB or MySQL and MongoDB containers (`pg_dumpall`, `mariadb-dump` or `mysqldump`, `mongodump`, run inside the container with its own credentials). The agent identifies SQLite files by their file header, regardless of extension, and uses SQLite's `VACUUM INTO` to make a consistent standalone copy that includes committed WAL data. Each database appears as its own checkbox, so you can select only the SQLite snapshot. Relative bind mounts such as `./local-folder:/data` are resolved against the Compose file's folder and backed up as host paths. Choose **Everything below** to include new local files, volumes and SQLite databases in later backups. Choosing individual items produces a partial backup, marked as such on its details page.

The agent checks that local Compose inputs exist before a backup starts. Missing or unsupported paths stop the backup rather than being silently omitted. System paths and sockets mounted into containers are listed as host requirements; they are not archived. The stack must have containers for the agent to inspect its actual mounts.

The agent streams each item through `tar`, gzip and AES-256-GCM encryption straight to the destination, so nothing is written unencrypted and no temporary copy is needed:

- **S3 compatible storage** with Bun's built in S3 client and multipart uploads: AWS, Cloudflare R2, Backblaze B2, MinIO, Wasabi.
- **A folder on the host**, which can also be a share mounted there.
- **SMB and NFS**, mounted by the agent to a private folder only while a job runs. This needs `cifs-utils` or `nfs-common`/`nfs-utils` and the agent running as root. SMB credentials go to a mode 600 file, never on the command line.

Each destination has its own random 256 bit key, stored encrypted on the controller. Every file gets a key derived from it with HKDF and a random salt, and is cut into 1 MiB frames whose nonce numbers them and marks the last one, so a changed, reordered or truncated file fails to decrypt. **Save the recovery key** the destination shows when it is created. With it, a backup can be read without the controller:

```bash
rabbithop-agent decrypt --key <recovery key> volume-shop_data-1a2b3c4d.tar.gz.dmbak | tar -xz -C /restore/here
rabbithop-agent decrypt --key <recovery key> dump-db.gz.dmbak | gunzip > db.sql
rabbithop-agent decrypt --key <recovery key> sqlite-state.db-12345678.db.gz.dmbak | gunzip > state.db
```

In "stop the containers" mode the database dumps and SQLite snapshots run first, then the containers of the stack stop, the folders are saved and the containers start again, also when the backup fails. "Keep them running" has no downtime but folders and files that change while they are read can be inconsistent, so select the separate dump or SQLite snapshot for a live database.

Plans run on a cron schedule in the controller's time zone (Bun's cron parser, so `@daily`, `MON-FRI` and the like work). Retention keeps the newest backup, then the newest of each of the last N days, weeks and months, so two backups on one day count as one daily backup. Verify decrypts every file and checks it against the hash taken when it was written.

Restore checks and stages the chosen archives before stopping the stack, then replaces each chosen folder or file. If a replacement fails, earlier replacements are rolled back before the containers restart. The restore page shows each host path and lets you map bind mounts and local files to another absolute path. Relative paths in a backup follow the current stack folder. Database dumps and SQLite snapshots are not loaded automatically, so a restore never replaces a running database by surprise. Load a database dump by hand, for example `gunzip < db.sql.gz | docker exec -i shop-db-1 psql -U postgres`. To recover a SQLite snapshot, decrypt it as above, stop the application, move aside the old database and its `-wal` and `-shm` files, put the standalone snapshot at the original database path, check file ownership, then start the application. Container images, external services and their credentials still need to be available separately.

Each stack backup is a full copy. That keeps restores simple and independent of other backups, at the cost of more storage than an incremental tool. Shares, which are often much larger, are backed up incrementally instead, see below.

### Backing up shares

**Backups** on a share in the Shares tab backs up the whole share folder to any backup destination, on a schedule with its own retention. Admins set the plan, start a backup, browse a snapshot and restore from it.

- **Incremental:** every backup is a complete snapshot, but only files that are new or changed since the last snapshot are read and uploaded. A file whose size, modified and change times and inode are the same as in the last snapshot is taken from it without being read.
- **Stored once:** files are cut into 4 MiB pieces. Each piece is compressed with zstd when that helps, encrypted with the destination's key, and stored under an HMAC of its content, so a piece that is stored already, from any file or snapshot, is not uploaded again. Copies of the same file take no extra space.
- **Resumable:** the first backup uploads everything, which can take days over a home connection. If it stops, the pieces already uploaded stay, and the next run uploads only the rest.
- **Retention:** the newest snapshot, then the newest of each of the last N days, weeks and months, as for stacks. Removing a snapshot also removes the pieces no remaining snapshot needs. If any remaining snapshot cannot be read, no piece is removed.
- **Restore:** browse a snapshot and restore everything, a folder or one file into a new folder in the share (`Restored 2026-12-23 0300` by default, owned by the share's owner) or into an empty folder anywhere on the host. Nothing that exists is replaced, so move the files where they belong afterwards.
- **Check:** Check reads the snapshot to its end and makes sure every piece it needs is stored. Read everything back also downloads and decrypts each piece and compares it with its id. On AWS S3 this costs download traffic; R2 and B2 charge little or nothing for it.
- **What is kept:** files, folders and symbolic links (stored as links, never followed), with their owners, permissions and modified times. Not kept: extended attributes, ACLs and hard links (each name is stored as its own file, which costs no space). A Time Machine backup restored from here may have to be started again on the Mac. Another filesystem mounted inside the share, sockets and devices are left out, and so is the share's recycle bin unless the plan includes it.
- **Live:** files are read while the share is in use. A file that changes while it is read is marked, and its copy may be from the middle of a write.
- **Layout:** each share has its own folder at the destination, `rabbithop/shares/<host>-<id>/<share>-<id>-<random>/`, with `chunks/` for the pieces and `snapshots/` for one encrypted file per snapshot. Deleting a share keeps this folder; remove it by hand when you no longer need it.
- **Needs:** an updated agent on the host. Backups, and restores into the share, need the share's filesystem mounted. A restore into a folder elsewhere on the host does not, so files come back even when the share's disk is gone.

Without the controller, copy the share's folder from the destination (for example with `rclone copy` or `aws s3 sync`) and restore with the recovery key:

```bash
rabbithop-agent snapshots --key <recovery key> --repo ./media-3-k2Jx9q
rabbithop-agent restore-share --key <recovery key> --repo ./media-3-k2Jx9q --to /restore/here
rabbithop-agent restore-share --key <recovery key> --repo ./media-3-k2Jx9q --snapshot 20261223-030000-x1y2z3.dmbak --path Photos/2024 --to /restore/2024
```

## Transfer between hosts

Open a stack and choose **Transfer**. Pick another online host and how the data travels.

**Directly between the hosts**, the default, needs no backup destination. RabbitHop writes the stack files on the target, copies the folders and files the stack reads from the host, creates the containers without starting them, and copies the named volumes, all while the source keeps running. Then it stops the source and sends only what changed since: new and changed files, and the removal of deleted ones. The stack is down only for that last pass and the start of the target, which is short when little changed. A file that changed is sent whole, so a large database file that is written often is sent again. The target opens a port for this one transfer and the source sends to it with a token and a key made for the transfer, encrypted with AES-256-GCM. The port closes when the transfer ends. When the source cannot reach the target, for example because the target's firewall blocks the port, the same encrypted data goes through the controller, which passes it from one agent to the other in parts without storing it. No SSH keys are needed, and nothing has to be opened in a firewall. Direct transfers need agent 1.4.0 or newer on both hosts.

**Through a backup destination** stops the source first, backs up the stack files, named volumes and the folders and files the stack reads from the host, verifies and restores them on the target. Both hosts must reach the destination, and the backup is kept.

Either way, RabbitHop then starts the target and waits for its healthchecks. It then removes the stopped source containers without removing their volumes or stack files. This prevents a restart policy from starting the old copy after a host reboot. To check the new copy before anything is removed, choose **Keep the old containers stopped**. Remove the old stack later with **Take it down first** checked. Services with `restart: always` start again when the old host reboots, even when stopped, so the Transfer page warns about them. If a step fails, RabbitHop stops the target and tries to restart the source. The backup is kept either way.

After a successful transfer the backup plan belongs to the stack on the new host, so scheduled backups follow the data, and the update settings of each service are copied. The old stack stays listed with a link to the new copy. Deploying, starting or restarting it is refused, so two copies never run at once. Remove it when the old volumes are no longer needed.

Database files in a named volume or a mounted folder are included while the database container is stopped. A database stored only in a container's writable layer is not transferable this way. The transfer checks that recognized database containers keep their data in a named volume or a mounted folder at their usual data path, and that the target mounts the same named volumes. Databases with a custom data path need a manual check.

Folders and files the stack reads from the host travel with it: bind mounts, build folders, `env_file` and `label_file` entries, and file based configs and secrets. Those inside the stack folder follow it to its folder on the new host. Those outside it keep their path, or go where you type on the Transfer page, and folders inside a moved folder move with it. The compose file on the new host is rewritten to match: a path inside the stack folder becomes relative, and a moved path is replaced. Each path on the new host must be missing or an empty folder, and a file path must be missing, because a transfer never replaces data there. A path that is also written in `.env` or a variable cannot be moved, so keep it or change the stack files first. The target restores the folders before it creates the containers, so Compose finds them in place, and then restores the named volumes. Stacks with folders need the updated agent on the new host. Stacks that `include` other compose files or `extends` a service from another file cannot be transferred, because paths in those files would not change. Adopted stacks can be transferred. They become managed stacks on the new host, and their folder on the old host is left as it is. Transfers between Docker and Podman are not supported. If the controller stops during a transfer, check both hosts before starting either stack.

## Activity

The pulse button in the header opens the jobs that are running: backups and restores of stacks and shares, checks, transfers, deploys, pulls and system updates. Each shows the step it is on, a progress bar, how much is done of how much, the speed and the time left. Jobs whose total is not known yet show a moving bar. The page of each job shows the same bar above its output. Finished jobs stay in the list for 30 minutes, and a message pops up in every open page when one finishes or fails. **Clear finished** hides them in this browser. Accounts limited to some hosts see only jobs on their hosts. Progress needs agent 1.4.0 or newer; older agents still show their jobs, without a bar.

## Network

**Network** in the top bar checks how agents reach the rest of the network. **Run all checks** checks every host, or **Check** one host and the paths to and from it. For each host it shows:

- The round trip over the agent's connection to the controller, and whether the agent reaches the controller's address over HTTP, as transfers through the controller do.
- A connection to 1.1.1.1 (or 8.8.8.8) by address, a DNS lookup of github.com, and HTTPS to Docker Hub, the GitHub registry and GitHub. Each line says what failed, so a missing route, broken DNS and a blocked registry look different.

The grid below shows every direct path between two agents, from the row's host to the column's host. The receiving agent opens a port for the check only, with a token made for it, and closes it again when the check ends. The sending agent tries each address of the receiver, measures the shortest of a few round trips and sends test data for 5 seconds to measure the speed in the direction a transfer would go. The receiver leaves the first second out, while the connection speeds up, and counts the rest as it arrives. Green is direct, yellow is direct but under 100 Mbit/s, and red has no direct path, so transfers between those two hosts go through the controller. Results stay until the next check or a restart of the controller. Checks need agent 1.4.0 or newer, and operators or admins to run them.

## Alerts

Every 30 seconds the controller looks at what the agents report. A condition has to hold for the rule's minutes before it fires, and the channels hear about it once when it starts and once when it clears:

| Rule                                   | Default                                                                                                        |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| Host offline                           | 2 minutes without the agent                                                                                    |
| Host CPU or memory high                | above 90% for 10 minutes                                                                                       |
| Filesystem almost full                 | above 90%                                                                                                      |
| Filesystem fills up soon               | full within 7 days at the growth of the last week, once there is a day of history                              |
| Software RAID degraded                 | an array is missing a member                                                                                   |
| Software RAID rebuilding               | an array rebuilds onto a new or spare disk, resolved when it is done                                           |
| Software RAID check found mismatches   | the last check of an array found mismatched blocks                                                             |
| Drive health                           | SMART failure; NVMe critical warning, low spare or media errors; SATA and SAS pending or uncorrectable sectors |
| SSD life used                          | 90% of rated endurance                                                                                         |
| Drive health unavailable               | SMART data cannot be read                                                                                      |
| Drive self-test failed                 | the newest SMART self-test of a drive found a fault                                                            |
| UPS on battery                         | the power went out and a UPS runs on its battery                                                               |
| UPS battery low                        | a UPS on battery reports a low battery, or its NUT server forces a shutdown                                    |
| UPS cannot be read                     | the controller, or a host the UPS powers, cannot read the UPS for 2 minutes                                    |
| Container unhealthy                    | failing healthcheck for 2 minutes                                                                              |
| Container restarting                   | restarting for 1 minute                                                                                        |
| Container crashed                      | a container of a deployed stack exited with an error, not stopped by a signal                                  |
| Container near its memory limit        | above 95% of its own limit for 5 minutes                                                                       |
| Backup failed, deploy or update failed | once per run                                                                                                   |
| Scheduled run failed                   | once per run                                                                                                   |
| Image update available                 | once per new version                                                                                           |
| RabbitHop update available             | once per new release                                                                                           |
| Firewall rules undone                  | when new rules were not kept in time                                                                           |

Each rule can be turned off, given another threshold or duration, and sent to some channels only, on the Alerts page. Alerts of a host whose agent is offline stay open, because there is no data to say they are over. Right after the controller starts, offline hosts are reported only after 3 minutes, so agents have time to reconnect.

Channels:

- **ntfy** on ntfy.sh or your own server, with priority and a link to the page. On ntfy.sh anyone who knows the topic can read it, so pick a long topic or use an access token.
- **Discord** through a channel webhook.
- **Email** through your SMTP server, with STARTTLS, TLS or neither.
- **Webhook**: a JSON POST with `event` (`alert.firing`, `alert.resolved`, `alert.event`, `alert.test`) and `alert` (`rule`, `severity`, `title`, `detail`, `link`, `host`, `at`). The header `X-RabbitHop-Signature: sha256=<hex>` is the HMAC-SHA256 of the body with the channel's secret, so a receiver can check it came from here.

Channel settings are stored encrypted. The header shows how many alerts fire, on every page.

## Firewall

### SSH

The SSH section of the Firewall tab decides who may open SSH connections to the host:

- **Who can connect:** Anyone, or only the addresses and networks you list (IPv4 and IPv6). **Add local networks** fills in the private ranges, and **Add where I am logged in from** adds the addresses of the SSH sessions open right now.
- **New connections from one address:** no limit, or at most 5 to 60 a minute. A connection over the limit is dropped, which stops scanners and scripts that open connections fast. It counts connections, not passwords: within one connection sshd still allows its own number of tries (`MaxAuthTries`, 6 by default), so slow guessing by hand is not stopped, and key-only login is what really ends password guessing. Ansible and scripts that open many connections may need a higher limit.
- **SSH port:** 22 unless sshd listens elsewhere. 0 turns the section off and leaves SSH to the rules.

These rules come before all others. With a list, rules for the SSH port do nothing, and the page says so. Without a list, blocking other traffic to the host still keeps SSH open, as before. Only new connections are judged: sessions that are open stay connected when you apply, also when their address is no longer allowed, and the page warns when someone is logged in from an address that could not log in again. If you cut yourself off anyway, RabbitHop still reaches the host, because the agent connects out to the controller and does not need SSH: change the settings on the page and apply them again. Limiting SSH needs the agent of 1.2.0 or newer.

### Rules

The rules are a list: each row allows or blocks a service or ports, from anyone, your local networks or the addresses you give, to the host or to published container ports. The service menu offers the ports open on the host right now, with the program or container behind them, and common services by name. Rows are checked from the top and the first that matches decides; move them with the arrows. **Edit as text** shows the same rules one per line, first match wins:

```
allow tcp 22 from 10.0.0.0/8 to host        # SSH from the LAN
deny tcp 5432 to containers                 # keep the database private
allow tcp 80,443 to containers
allow any 53 from 2001:db8::/32 to host
```

A rule is allow or deny, tcp, udp or any, up to 15 ports or ranges, then optionally `from` an address or network (IPv4 or IPv6) and `to host` or `to containers`, which is the default. A row with several sources is written as one line for each. Text the list cannot show, such as a line that holds only a note, stays text. Container rules use the published port, the one people connect to, not the port inside the container. Two settings cover the rest: whether other traffic to the host is blocked (loopback, replies, ping, SSH as set above and traffic from container networks still pass) and whether other published ports are open or blocked.

Before anything is applied, the tab shows every published port and every program listening on the host with what the rules do to it, such as "allowed from 10.0.0.0/8, otherwise blocked", and the exact nftables rules.

How it works on the host:

- The agent writes one table, `inet rabbithop`, with an input chain for the host and a forward chain for published ports, for IPv4 and IPv6 at once. The whole table is replaced in one `nft -f` transaction, so rules nft refuses change nothing.
- Tables of other programs stay as they are. Every packet passes each table and a drop in any of them is final, so a block here holds with Docker on iptables or on nftables, with Podman, ufw or firewalld. An allow here does not open what another table blocks.
- Container rules match connections Docker or Podman translated to a container (`ct status dnat`) by the port they were made to (`ct original proto-dst`), so traffic between containers is never touched.
- Applied rules are pending for 90 seconds. Keep them on the page, or they undo themselves, also when the agent restarts in between, and the alert "Firewall rules undone" tells you. If a rule cuts you off, wait and the previous rules come back.
- After a reboot the agent puts the kept rules back when it starts, and every minute it checks that the table is still there. Restarting `nftables.service` runs `flush ruleset`, which removes every table, so the agent writes it again.
- "Remove all rules" deletes the table.

## Settings

Open **Settings** from the menu under your name. Everything on the page applies to your account only.

| Setting               | Default                | Choices                                          |
| --------------------- | ---------------------- | ------------------------------------------------ |
| Theme                 | System                 | System, light, dark                              |
| Network traffic       | Bits per second (Mbps) | Bits or bytes per second                         |
| Memory and disk sizes | 1 GB = 1024 MB         | 1 GB = 1024 MB, 1 GiB = 1024 MiB, 1 GB = 1000 MB |
| Time zone             | The controller's `TZ`  | Any IANA time zone                               |
| Clock                 | 24 hour                | 24 or 12 hour                                    |
| Charts open on        | 1h                     | 1h, 6h, 24h, 7d, 30d, 1y                         |

The time zone and clock apply to dates on the pages, charts and container logs. Job output keeps the controller's clock, because the time is written into each line when it runs.

Below the display settings:

- **Password**: needs the current password. Every other session is signed out.
- **Authenticator app**: scan a new code, then confirm with the current password and a code from the new app. The old app keeps working until then.
- **Signed in sessions**: every browser signed in to your account, with its address and when it expires. Sign out one, or all but this one.

Password and authenticator changes allow 10 attempts per 10 minutes, and every change is in the audit log.

## Accounts

Admins open **Accounts** from the menu under their name. **New account** asks for a username, a role and the hosts the account sees, and gives a link to send to the new person. The link works once, for 24 hours. With it they choose their own password and connect their authenticator app, so nobody else ever knows them.

| Role     | Can                                                                                                                                                                                 |
| -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Viewer   | Look at hosts, containers, stacks, logs, metrics, backups, updates and alerts. Values in .env files are hidden.                                                                     |
| Operator | Also start, stop, restart and remove containers, open container shells, create, edit, deploy and remove stacks, run, restore, verify and transfer backups, and apply image updates. |
| Admin    | Everything else: adding and removing hosts, the firewall, disks and RAID, shares, UPS, OS updates and reboots, alerts, backup destinations, registries, the audit log and accounts. |

- **Hosts**: an account sees all hosts, including ones added later, or only the hosts ticked for it. Other hosts are hidden everywhere: in the tree, the overview, Backups, Updates and Alerts, and their pages answer as if they did not exist. Pages about every host at once, such as UPS, are hidden as well. Admins always see every host.
- **Reset**: for a lost phone or a forgotten password, **Reset and make a link** clears both, signs the person out everywhere and gives a new link to set them again.
- **Turn off**: stops an account from signing in and signs it out, but keeps it for later.
- **Delete**: removes the account. The audit log keeps what it did.

Give Operator only to people you would trust with root on those hosts: a stack can run privileged containers and mount any folder of the host.

You cannot change your own role, turn off or delete your own account, so there is always an admin left. A change of role or hosts applies to open pages within seconds. Every account change is in the audit log.

## Security

The agent talks to the Docker socket, which is equal to root on that host. Whoever controls the controller controls every host, so:

- Every account needs a password and an authenticator code. A code can be used once.
- Every request is checked against the account's role and hosts before it reaches the page. A new page is closed to viewers unless it is opened on purpose, and a test fails when a page has no level set.
- Invite and reset links are stored only as digests, work once and expire after 24 hours.
- Changing the password signs out every other session, and other sessions can be signed out from Settings at any time.
- The first run page is guarded by a setup token, so nobody else on the network can create the first account.
- Agent secrets, join tokens and session tokens are stored only as digests.
- Forms carry a CSRF token, writes from other origins are refused and the browser socket checks the origin.
- Environment variable values are never sent to the controller, only their names.
- Direct transfers and network checks open a port on an agent only while they run, and answer only requests with a token made for them. Transfer data is encrypted and authenticated with a key made for each transfer, and changes are unpacked apart and moved into place without following links.
- Every action, sign in and failed sign in is in the audit log.

Put the controller behind HTTPS. Over plain HTTP the agent secret and session cookies cross the network in clear text.

## Development

```bash
bun test                          # in-memory SQLite, includes an end to end test with a fake Docker engine
TEST_DATABASE=postgres bun test   # the same on PGlite
bun run typecheck                 # bun check
bun run format                    # bun fmt, with the settings in .prettierrc.json
bun run build                     # dist/controller, dist/agent-linux-x64, dist/agent-linux-arm64
```

Layout:

- `src/controller/` the web server. `hub.ts` holds the agent connections, `db/` the queries and migrations for SQLite and PostgreSQL, `routes/` the pages and the agent API, `ssr/` the HTML and the stylesheet. Deploys, backups, transfers, updates, alerts and the firewall each have their own module.
- `src/agent/` the agent. `docker.ts` talks to the Engine API over the unix socket, also for Podman. `connection.ts` is one WebSocket session, `stacks.ts` runs compose, `backup/` streams encrypted backups, `firewall.ts` writes the nftables table, `metrics.ts` and `storage.ts` read the host.
- `src/shared/` code used by the controller, the agent and the browser: the message protocol, compose checks, firewall rules, time formats.
- `src/web/` the browser script: live page regions, charts, the compose editor and the log viewer.
- `tests/` with stand-ins for the Docker Engine API, compose, nft, S3 and the alert receivers.

Pages are rendered on the server. Elements marked `data-live` are fetched again and swapped when the browser socket reports a change.

## Support

RabbitHop is free and stays free. If it saves you time, you can [donate](https://rabbit-company.com/donation) to Rabbit Company, which builds it, or wear the [RabbitHop T-Shirt](https://rabbit-company.com/product?id=7&color=Black%20Heather&size=M).

## License

EUPL-1.2
