#!/usr/bin/env bash
# Arm A (stock v1.12.2 engine) or Arm B (PR #2210 engine image) via $1
set -uo pipefail
ARM="${1:-A}"
START="${2:-0}"
COUNT="${3:-48}"
emit(){ echo "::warning title=LH14931::$*"; }
# notice annotations do not surface publicly; warning/error do. Keep markers single-line.
emit_tail(){ local label="$1"; shift; local out; out=$("$@" 2>&1 | tail -5 | tr "\n" "|" | cut -c1-600); emit "$label: $out"; }
emiterr(){ echo "::error title=LH14931::$*"; }
emit "ARM $ARM slice start=$START count=$COUNT kernel=$(uname -r)"
echo "=== ARM $ARM start $(date -Is) ==="
uname -a; nproc; free -h; df -h /
sudo modprobe iscsi_tcp && echo "iscsi_tcp OK"
sudo apt-get update -qq
sudo apt-get install -y -qq open-iscsi nfs-common cryptsetup dmsetup > /tmp/apt.log 2>&1 || tail -20 /tmp/apt.log
sudo systemctl stop multipathd 2>/dev/null || true
echo "InitiatorName=iqn.2026-12.com.example:runner" | sudo tee /etc/iscsi/initiatorname.iscsi >/dev/null
sudo iscsid || sudo systemctl start iscsid || true
sleep 2; ps aux | grep iscsid | grep -v grep || true

# k3s single node
curl -sfL https://get.k3s.io | INSTALL_K3S_EXEC="--disable traefik --disable servicelb --write-kubeconfig-mode 644" sh - > /tmp/k3s-install.log 2>&1 || tail -30 /tmp/k3s-install.log
# KUBECONFIG FIX: do not rely on sudo -E preserving KUBECONFIG (sanity failed
# that way; node wrapper masked exit 3 as 1). `k3s kubectl` reads
# /etc/rancher/k3s/k3s.yaml itself. Also install a user kubeconfig copy.
for i in $(seq 1 60); do [ -s /etc/rancher/k3s/k3s.yaml ] && break; sleep 2; done
sudo ls -l /etc/rancher/k3s/k3s.yaml || true
mkdir -p "$HOME/.kube"
sudo cp /etc/rancher/k3s/k3s.yaml "$HOME/.kube/config" && sudo chown "$(id -u):$(id -g)" "$HOME/.kube/config" && chmod 600 "$HOME/.kube/config" || true
export KUBECONFIG="$HOME/.kube/config"
K="sudo k3s kubectl"
emit "k3s version: $(k3s --version 2>&1 | head -1)"
NODE_OK=0
for i in $(seq 1 60); do
  if $K get nodes 2>/tmp/kubectl-err.log | grep -q " Ready"; then NODE_OK=1; break; fi
  sleep 5
done
if [ "$NODE_OK" != 1 ]; then
  emiterr "KUBECONFIG/NODE FAILED after 300s"
  emit_tail "kubectl get nodes error" cat /tmp/kubectl-err.log
  emit_tail "k3s service" sudo systemctl status k3s --no-pager -l
  emit_tail "k3s install log" tail -20 /tmp/k3s-install.log
  exit 4
fi
emit "KUBECONFIG OK node Ready"
$K get nodes -o wide
kubectl get nodes 2>&1 | head -3 || emit "plain kubectl with user kubeconfig failed (sudo k3s kubectl path is primary)"

if [ "$ARM" = "B" ]; then
  echo "=== building PR #2210 engine image ==="
  git clone --depth 50 https://github.com/Subhasis0007/longhorn-engine.git /tmp/le
  cd /tmp/le && git fetch --depth 50 origin fix-14931-frontend-shutdown-deadlock-clean && git checkout d94334ca2e38df082d8eedfa666cbaa6759daf63
  git log -1 --oneline
  docker build -t longhornio/longhorn-engine:pr2210 . > /tmp/engine-build.log 2>&1 || { tail -50 /tmp/engine-build.log; exit 2; }
  docker save longhornio/longhorn-engine:pr2210 | sudo k3s ctr images import -
  sudo k3s ctr images ls | grep longhorn-engine || true
  cd -
fi

# Longhorn v1.12.2
curl -sfL https://raw.githubusercontent.com/longhorn/longhorn/v1.12.2/deploy/longhorn.yaml -o /tmp/longhorn.yaml
if [ "$ARM" = "B" ]; then
  sed -i 's#longhornio/longhorn-engine:v1.12.2#longhornio/longhorn-engine:pr2210#g' /tmp/longhorn.yaml
  grep -n "longhorn-engine" /tmp/longhorn.yaml | head
fi
$K apply -f /tmp/longhorn.yaml > /tmp/lh-apply.log 2>&1; tail -5 /tmp/lh-apply.log
echo "waiting longhorn pods..."
for i in $(seq 1 90); do
  ready=$($K -n longhorn-system get pods --no-headers 2>/dev/null | awk '$2 ~ /^([0-9]+)\/\1$/ && $3=="Running"{c++} END{print c+0}')
  total=$($K -n longhorn-system get pods --no-headers 2>/dev/null | wc -l)
  echo "pods ready-ish $ready/$total $(date +%T)"
  $K -n longhorn-system get deploy longhorn-driver-deployer -o jsonpath='{.status.readyReplicas}' 2>/dev/null | grep -q 1 && \
  $K -n longhorn-system get pods -l app=longhorn-manager --no-headers 2>/dev/null | grep -q Running && \
  $K -n longhorn-system get pods -l app=longhorn-instance-manager --no-headers 2>/dev/null | grep -q Running && break
  sleep 10
done
$K -n longhorn-system get pods -o wide
if ! $K -n longhorn-system get pods -l app=longhorn-manager --no-headers 2>/dev/null | grep -q Running; then
  emiterr "LONGHORN MANAGER NOT RUNNING"
  emit_tail "longhorn pods" $K -n longhorn-system get pods --no-headers
  emit_tail "longhorn events" $K -n longhorn-system get events --sort-by=.lastTimestamp
  exit 5
fi
emit "LONGHORN MANAGER RUNNING"
$K -n longhorn-system patch settings.longhorn.io default-replica-count --type merge -p '{"value":"1"}' || true
$K -n longhorn-system patch settings.longhorn.io offline-replica-rebuilding --type merge -p '{"value":"true"}' || true
$K apply -f - <<'YAML'
apiVersion: storage.k8s.io/v1
kind: StorageClass
metadata: {name: longhorn-1}
provisioner: driver.longhorn.io
allowVolumeExpansion: true
parameters:
  numberOfReplicas: "1"
  staleReplicaTimeout: "30"
  fsType: "ext4"
  dataLocality: "best-effort"
  migratable: "true"
YAML

IM=$($K -n longhorn-system get pods -l app=longhorn-instance-manager -o jsonpath='{.items[0].metadata.name}')
echo "instance-manager pod: $IM"

collect() {
  echo "===== COLLECT $1 $(date -Is) ====="
  ps -eLo pid,ppid,stat,wchan:32,comm | grep -E 'iscsid|STAT| D ' || true
  for p in $(pgrep iscsid || true); do echo "-- /proc/$p/stack"; sudo cat /proc/$p/stack 2>&1 | head -30; echo "-- status"; grep -E 'State|Threads' /proc/$p/status; done
  sudo iscsiadm -m session -P 3 2>&1 | head -60 || true
  lsblk || true
  sudo dmesg | tail -60 || true
  $K -n longhorn-system get volumes.longhorn.io,engines.longhorn.io,replicas.longhorn.io,pods -o wide 2>&1 | head -60 || true
  $K -n longhorn-system logs "$IM" --tail=200 2>&1 | tail -200 || true
  echo "===== END COLLECT $1 ====="
}

make_vol() {
  local name=$1
  $K apply -f - <<YAML
apiVersion: v1
kind: PersistentVolumeClaim
metadata: {name: $name}
spec:
  accessModes: [ReadWriteOnce]
  storageClassName: longhorn-1
  resources: {requests: {storage: 1Gi}}
---
apiVersion: v1
kind: Pod
metadata: {name: $name-pod}
spec:
  restartPolicy: Never
  containers: [{name: c, image: busybox:1.36, command: ["sh","-c","echo hello > /data/f; cat /data/f; sleep 60"],
    volumeMounts: [{name: v, mountPath: /data}]}]
  volumes: [{name: v, persistentVolumeClaim: {claimName: $name}}]
YAML
}

echo "=== sanity normal attach ==="
make_vol sanity
$K wait --for=condition=Ready pod/sanity-pod --timeout=300s || { emiterr "SANITY ATTACH FAILED"; emit_tail "sanity pod" $K get pod sanity-pod -o wide; emit_tail "sanity pvc" $K get pvc sanity; emit_tail "sanity events" $K get events --sort-by=.lastTimestamp; emit_tail "lh volumes" $K -n longhorn-system get volumes.longhorn.io,engines.longhorn.io,replicas.longhorn.io; $K describe pod sanity-pod; collect sanity-fail; exit 3; }
emit "SANITY ATTACH OK"
$K logs sanity-pod || true
$K -n longhorn-system exec "$IM" -- ps aux 2>/dev/null | head -40 || $K -n longhorn-system exec "$IM" -- sh -c 'ps aux || ls /proc' | head -40
sudo iscsiadm -m session || true; lsblk
$K delete pod sanity-pod pvc sanity --wait=true --timeout=180s && echo "sanity detach OK"; emit "SANITY DETACH OK"
sleep 5

echo "=== fault injection loop arm $ARM ==="
HANG=0
VALID=0
delays=(0 125 250 375 500 625 750 875 1000 1125 1250 1375 1500 1750 2000 2500 3000 4000 0 250 500 750 1000 1250 1500 2000 125 375 625 875 1125 1375 1750 2500 0 500 1000 1500 2000 3000 250 750 1250 1750 2500 3500 500 1000)
delays=("${delays[@]:$START:$COUNT}")
emit "iterations planned=${#delays[@]}"
for idx in "${!delays[@]}"; do
  i=$((idx+1)); d=${delays[$idx]}; name="repro-$i"
  echo "--- iter $i delay=${d}ms $(date -Is)"
  make_vol "$name" >/dev/null
  # wait until engine CR exists (instance creation starting), max 60s, then apply delay
  for w in $(seq 1 120); do
    $K -n longhorn-system get engines.longhorn.io -o name 2>/dev/null | grep -q "$name" && break
    sleep 0.5
  done
  if ! $K -n longhorn-system get engines.longhorn.io -o name 2>/dev/null | grep -q "$name"; then
    echo "iter $i INVALID engine CR never appeared"; emit "iter $i INVALID no engine CR"
    $K delete pod "$name-pod" pvc "$name" --wait=true --timeout=60s >/dev/null 2>&1 || true
    continue
  fi
  VALID=$((VALID+1))
  echo "engine CR seen $(date +%T.%3N), sleeping ${d}ms"
  python3 -c "import time; time.sleep($d/1000)"
  # variant: every 3rd iter, kill replica process first (reporter fault injection)
  if [ $((i % 3)) -eq 0 ]; then
    echo "killing replica process for $name"
    $K -n longhorn-system exec "$IM" -- sh -c "pkill -9 -f 'replica.*$name' || pkill -9 -f '$name.*replica' || true; ps aux | grep -i $name | grep -v grep || true" 2>&1 | head -20 || true
  fi
  if [ $((i % 3)) -eq 1 ]; then
    echo "SIGINT engine process for $name"
    $K -n longhorn-system exec "$IM" -- sh -c "pkill -INT -f 'engine.*$name' || true" 2>&1 | head -5 || true
  fi
  if [ $((i % 4)) -eq 2 ]; then
    echo "kill replica + SIGINT engine for $name"
    $K -n longhorn-system exec "$IM" -- sh -c "pkill -9 -f 'replica.*$name' || true; pkill -INT -f 'engine.*$name' || true" 2>&1 | head -5 || true
  fi
  start=$(date +%s)
  $K delete pod "$name-pod" pvc "$name" --wait=false >/dev/null 2>&1
  # watch up to 80s
  outcome="clean"
  for s in $(seq 1 80); do
    if ps -eLo stat,comm | awk '$1 ~ /^D/ && $2=="iscsid"{f=1} END{exit !f}'; then
      echo "!!! iscsid D STATE iter $i after ${s}s"; emiterr "ISCSID D STATE iter $i after ${s}s"
      collect "hang-iter-$i"
      outcome="hang"; HANG=1
      # observe recovery up to 70 more seconds
      for r in $(seq 1 14); do sleep 5; ps -eLo pid,stat,wchan:32,comm | grep iscsid || true; done
      collect "hang-iter-$i-after"
      break
    fi
    if ! $K get pvc "$name" >/dev/null 2>&1; then
      dur=$(( $(date +%s) - start ))
      echo "iter $i detached in ${dur}s"
      if [ "$dur" -ge 40 ]; then echo "!!! 45s-class stall iter $i dur=${dur}s"; collect "stall-iter-$i"; outcome="hang"; HANG=1; fi
      break
    fi
    sleep 1
    if [ "$s" -eq 80 ]; then echo "!!! detach timeout 80s iter $i"; collect "timeout-iter-$i"; outcome="hang"; HANG=1; fi
  done
  echo "iter $i outcome=$outcome"; if [ $((i % 4)) -eq 0 ] || [ "$outcome" != clean ]; then emit "iter $i delay=${d}ms outcome=$outcome"; fi
  [ "$HANG" -eq 1 ] && break
  $K delete pod "$name-pod" pvc "$name" --wait=true --timeout=120s >/dev/null 2>&1 || true
  sleep 3
done

echo "=== RESULT arm=$ARM hang=$HANG valid=$VALID $(date -Is) ==="; emit "RESULT arm=$ARM hang=$HANG valid_iterations=$VALID"
collect final
if [ "$ARM" = "A" ]; then [ "$HANG" -eq 1 ] && echo "ARM A BUG REPRODUCED" && exit 0 || { echo "ARM A NO HANG OBSERVED"; exit 1; }; fi
if [ "$ARM" = "B" ]; then [ "$HANG" -eq 0 ] && echo "ARM B CLEAN" && exit 0 || { echo "ARM B HANG OBSERVED"; exit 1; }; fi
