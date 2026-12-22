#!/usr/bin/env bash
# Manual test helper for disk management. Run it inside a throwaway Debian VM
# that has the RabbitHop agent installed and a few extra blank disks.
#
# On the machine that runs the VM, make the disks and start the VM with them:
#   tests/manual/vm-disks.sh images 4 8G      # writes disk-1.qcow2 .. disk-4.qcow2
#   qemu-system-x86_64 ... $(tests/manual/vm-disks.sh qemu-args 4)
#
# Inside the VM (as root), with DM_DISPOSABLE=1 for anything that changes disks:
#   vm-disks.sh status               arrays, members, fstab and mdadm.conf lines
#   vm-disks.sh fail <array> <part>  marks a member faulty, as a dying disk would
#   vm-disks.sh forget <array>       unmounts and stops the array and removes it from
#                                    fstab and mdadm.conf, as a reinstall would
#   vm-disks.sh mismatch <array>     writes junk to one member of a mirror, so the
#                                    next check counts mismatches
#   vm-disks.sh reset                stops every array that is not the system's and
#                                    wipes all disks that hold no mounted filesystem
#
# For shares (as root, nothing on the disks changes):
#   vm-disks.sh smb-test <share> <user>   writes a file over SMB as a share user, shows
#                                         who owns it on disk, and deletes it
#   vm-disks.sh nfs-test <folder> [vers]  mounts the folder over NFS from this host
#                                         (add 127.0.0.1 to the share's clients), writes
#                                         a file, shows who owns it, and cleans up
#   vm-disks.sh nfs-versions              the versions the NFS server runs and the
#                                         ones nfs.conf asks for
#
# A walk through all of it:
#   1. Turn on Disk management in the host's Settings tab, create a RAID 1 of two
#      disks and a RAID 5 of three. Reboot: both come back mounted.
#   2. Replace a working member, then `fail` one and replace the faulty one. The
#      "Software RAID rebuilding" alert fires and resolves.
#   3. Add a spare, then `fail` a member: the array rebuilds onto the spare.
#   4. `mismatch` the RAID 1 and start a check from its page: the check alert fires.
#   5. `forget` an array: it shows under "Arrays to set up"; import it, then reboot.
#   6. Delete both arrays; the disks show as free again.
#   7. Create a RAID 1 again and `apt install samba nfs-kernel-server`. Turn on File
#      sharing, add the share user alice and a share media on the array, with alice
#      read and write over SMB and 127.0.0.1 over NFS. `smb-test media alice` and
#      `nfs-test /srv/<array>/media`: both files belong to the share's owner.
#   8. Turn on NFS 3 on the Shares tab: `nfs-versions` shows +3, and
#      `nfs-test /srv/<array>/media 3` works. Turn it off again.
#   9. `umount /srv/<array>`: `smb-test` is refused, `nfs-test` finds no export, and
#      nothing lands on the system disk. Reboot with the array's disks detached for
#      the same check at boot. `mount -a` or reattach, and both work again.
#  10. `chown root:root /srv/<array>/media`: the Shares tab says writes fail; Give to
#      the owner, and `smb-test` works again.
#  11. Use for backups over NFS, back up a stack from another host to it, and restore.
set -euo pipefail

die() {
	echo "vm-disks: $*" >&2
	exit 1
}

disposable() {
	[[ "${DM_DISPOSABLE:-}" == 1 ]] || die "this changes disks; run it in a throwaway VM with DM_DISPOSABLE=1"
	[[ $EUID -eq 0 ]] || die "run as root"
}

# The md device of an array by name (/dev/md/<name>) or device.
array_dev() {
	local a=$1
	if [[ -e /dev/md/$a ]]; then
		readlink -f "/dev/md/$a"
	elif [[ -b /dev/$a ]]; then
		echo "/dev/$a"
	elif [[ -b $a ]]; then
		echo "$a"
	else
		die "no array $a"
	fi
}

is_system_array() {
	local dev=$1 target
	for target in / /boot /boot/efi /usr /var; do
		local src
		src=$(findmnt -nro SOURCE --target "$target" 2>/dev/null || true)
		[[ -n $src ]] || continue
		if lsblk -nso KNAME "$src" 2>/dev/null | grep -qx "$(basename "$dev")"; then return 0; fi
	done
	return 1
}

cmd=${1:-help}
shift || true
case $cmd in
images)
	count=${1:-4}
	size=${2:-8G}
	for i in $(seq 1 "$count"); do
		[[ -e disk-$i.qcow2 ]] || qemu-img create -q -f qcow2 "disk-$i.qcow2" "$size"
		echo "disk-$i.qcow2"
	done
	;;
qemu-args)
	count=${1:-4}
	(( count <= 6 )) || die "one AHCI controller takes 6 disks"
	# SATA disks with serial numbers look like real drives to RabbitHop.
	printf -- '-device ahci,id=ahci0 '
	for i in $(seq 1 "$count"); do
		printf -- '-drive file=disk-%d.qcow2,if=none,id=d%d -device ide-hd,drive=d%d,bus=ahci0.%d,serial=DMTEST%04d ' "$i" "$i" "$i" "$((i - 1))" "$i"
	done
	echo
	;;
status)
	cat /proc/mdstat
	for md in /dev/md/*; do
		[[ -e $md ]] || continue
		echo
		echo "== $md"
		mdadm --detail "$md" | sed -n '/Raid Level\|State :\|UUID\|Mismatch\|active sync\|spare\|faulty\|rebuilding/p'
		echo "mismatch_cnt: $(cat "/sys/block/$(basename "$(readlink -f "$md")")/md/mismatch_cnt" 2>/dev/null || echo -)"
	done
	echo
	echo "== /etc/fstab"
	grep -n -A1 '# RabbitHop array' /etc/fstab || echo "(no RabbitHop lines)"
	echo "== mdadm.conf"
	grep -h '^ARRAY' /etc/mdadm/mdadm.conf /etc/mdadm.conf 2>/dev/null || echo "(no ARRAY lines)"
	;;
fail)
	disposable
	dev=$(array_dev "${1:?array}")
	part=${2:?member, such as sdb1}
	mdadm --manage "$dev" --fail "/dev/${part#/dev/}"
	;;
forget)
	disposable
	name=${1:?array}
	dev=$(array_dev "$name")
	is_system_array "$dev" && die "$name holds the running system"
	uuid=$(mdadm --detail --export "$dev" | sed -n 's/^MD_UUID=//p')
	fs_uuid=$(blkid -s UUID -o value "$dev" || true)
	umount "$dev" 2>/dev/null || true
	mdadm --stop "$dev"
	[[ -n $fs_uuid ]] && sed -i "\#UUID=$fs_uuid #d" /etc/fstab
	sed -i "/# RabbitHop array $name\$/d" /etc/fstab
	for conf in /etc/mdadm/mdadm.conf /etc/mdadm.conf; do
		[[ -f $conf ]] && sed -i "/UUID=$uuid/Id" "$conf"
	done
	systemctl daemon-reload
	echo "Stopped $name and removed it from fstab and mdadm.conf; it should show under Arrays to set up within 5 minutes."
	;;
mismatch)
	disposable
	dev=$(array_dev "${1:?array}")
	level=$(mdadm --detail --export "$dev" | sed -n 's/^MD_LEVEL=//p')
	[[ $level == raid1 ]] || die "only for RAID 1, where both copies are plain data"
	member=$(mdadm --detail --export "$dev" | sed -n 's/^MD_DEVICE_dev_.*_DEV=//p' | head -n1)
	offset=$(mdadm --examine "$member" | sed -n 's/.*Data Offset : \([0-9]*\) sectors.*/\1/p')
	[[ -n $offset ]] || die "cannot read the data offset of $member"
	# 1 MiB of junk 64 MiB into the data area, behind the filesystem's back.
	dd if=/dev/urandom of="$member" bs=512 seek=$((offset + 131072)) count=2048 conv=notrunc,fsync status=none
	echo "Wrote junk to $member; start a check from the array's page."
	;;
reset)
	disposable
	for md in /dev/md/*; do
		[[ -e $md ]] || continue
		dev=$(readlink -f "$md")
		is_system_array "$dev" && continue
		umount "$dev" 2>/dev/null || true
		mdadm --stop "$dev"
	done
	for disk in $(lsblk -dnro NAME,TYPE | awk '$2 == "disk" { print $1 }'); do
		if lsblk -nro MOUNTPOINT "/dev/$disk" | grep -q .; then continue; fi
		if lsblk -nro FSTYPE "/dev/$disk" | grep -qx swap; then continue; fi
		for part in $(lsblk -nro NAME "/dev/$disk" | tail -n +2); do mdadm --zero-superblock "/dev/$part" 2>/dev/null || true; done
		wipefs -aq "/dev/$disk"
		sgdisk -Zq "/dev/$disk" >/dev/null
		echo "wiped /dev/$disk"
	done
	for file in /etc/fstab /etc/mdadm/mdadm.conf /etc/mdadm.conf; do
		[[ -f $file ]] && sed -i '/^# RabbitHop array/{N;d}' "$file"
	done
	systemctl daemon-reload
	command -v update-initramfs >/dev/null && update-initramfs -u
	;;
smb-test)
	[[ $EUID -eq 0 ]] || die "run as root"
	share=${1:?share}
	user=${2:?share user}
	command -v smbclient >/dev/null || die "apt install smbclient"
	path=$(testparm -s --section-name="$share" --parameter-name=path 2>/dev/null) || die "Samba has no share $share"
	read -rsp "Password of $user: " PASSWD
	echo
	export PASSWD
	file="dm-test-$$.txt"
	echo "written over SMB by $user" >"/tmp/$file"
	smbclient "//localhost/$share" -U "$user" -m SMB3 -c "put /tmp/$file $file"
	stat -c "on disk: %n belongs to %U:%G, mode %a" "$path/$file"
	smbclient "//localhost/$share" -U "$user" -m SMB3 -c "del $file"
	rm -f "/tmp/$file"
	;;
nfs-test)
	[[ $EUID -eq 0 ]] || die "run as root"
	folder=${1:?folder, such as /srv/tank/media}
	vers=${2:-4.2}
	target=$(mktemp -d /tmp/dm-nfs-test.XXXXXX)
	trap 'umount "$target" 2>/dev/null || true; rmdir "$target"' EXIT
	mount -t nfs -o "nfsvers=$vers" "localhost:$folder" "$target"
	file="dm-test-$$.txt"
	echo "written over NFS $vers by root" >"$target/$file"
	stat -c "on disk: %n belongs to %U:%G (root on the client is mapped to the owner)" "$folder/$file"
	rm -f "$target/$file"
	;;
nfs-versions)
	echo "running: $(cat /proc/fs/nfsd/versions 2>/dev/null || echo 'nfsd not running')"
	for key in vers3 vers4 vers4.0 vers4.1 vers4.2; do
		echo "nfs.conf $key=$(nfsconf --get nfsd "$key" 2>/dev/null || echo unset)"
	done
	;;
*)
	awk 'NR > 1 && /^#/ { sub(/^# ?/, ""); print; next } NR > 1 { exit }' "$0"
	;;
esac
