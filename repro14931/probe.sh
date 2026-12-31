#!/usr/bin/env bash
set -euo pipefail
set -x
uname -a; cat /etc/os-release; nproc; free -h; df -h / /tmp
ls -l /dev/kvm || true
ls /sys/class/iscsi_session || echo "no iscsi_session yet"
modinfo iscsi_tcp || echo "modinfo iscsi_tcp failed"
sudo modprobe iscsi_tcp && echo "modprobe iscsi_tcp OK"
ls /sys/class/iscsi_session && echo "iscsi_session present"
lsmod | grep -i iscsi || true
docker --version || true
sudo dmesg | tail -20 || echo "dmesg denied"
sudo apt-get update -qq
sudo apt-get install -y -qq open-iscsi tgt > /tmp/apt.log 2>&1; tail -5 /tmp/apt.log
sudo mkdir -p /run/lock /var/lib/iscsi
echo "InitiatorName=iqn.2026-12.com.example:runner" | sudo tee /etc/iscsi/initiatorname.iscsi
sudo iscsid || sudo systemctl start iscsid || true
sleep 2; ps aux | grep iscsid | grep -v grep
truncate -s 512M /tmp/backing.img
sudo tgtd || true
sleep 2
sudo tgtadm --lld iscsi --op new --mode target --tid 1 --targetname iqn.2026-12.com.example:disk1
sudo tgtadm --lld iscsi --op new --mode logicalunit --tid 1 --lun 1 --backing-store /tmp/backing.img
sudo tgtadm --lld iscsi --op bind --mode target --tid 1 --initiator-address 127.0.0.1
sudo tgtadm --lld iscsi --op show --mode target
sudo iscsiadm -m discovery -t sendtargets -p 127.0.0.1:3260
sudo iscsiadm -m node -T iqn.2026-12.com.example:disk1 -p 127.0.0.1:3260 --login
sleep 3
lsblk; sudo iscsiadm -m session -P 3 || true
DEV=$(lsblk -ndo NAME,SIZE | awk '$2=="512M"{print $1}' | head -1)
echo "device=$DEV"
sudo dd if=/dev/$DEV of=/dev/null bs=512 count=8 status=none && echo "READ sector0 OK"
sudo iscsiadm -m node -T iqn.2026-12.com.example:disk1 -p 127.0.0.1:3260 --logout
echo "LOGOUT OK"
ps -eLo pid,stat,wchan:32,comm | grep -E 'iscsid|STAT' || true
sudo dmesg | tail -40 || true
echo "PROBE PASS"
