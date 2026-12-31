#!/usr/bin/env bash
# Arm A (stock v1.12.2 engine) or Arm B (PR #2210 engine image) via $1
set -uo pipefail
ARM="${1:-A}"
START="${2:-0}"
COUNT="${3:-48}"
emit(){ echo "::warning title=LH14931::$*"; if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then echo "- LH14931 $*" >> "$GITHUB_STEP_SUMMARY"; fi; }
# notice annotations do not surface publicly; warning/error do. Keep markers single-line.
emit_tail(){ local label="$1"; shift; local out; out=$("$@" 2>&1 | tail -5 | tr "\n" "|" | cut -c1-600); emit "$label: $out"; }
emiterr(){ echo "::error title=LH14931::$*"; if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then echo "- LH14931 ERROR $*" >> "$GITHUB_STEP_SUMMARY"; fi; }
T0=$(date +%s); stage(){ emit "STAGE $1 elapsed=$(( $(date +%s)-T0 ))s"; }
emit "ARM $ARM slice start=$START count=$COUNT kernel=$(uname -r)"
echo "=== ARM $ARM start $(date -Is) ==="
# Arm B SPEED+RELIABILITY: full engine Dockerfile build (zypper/libqcow/tgt/
# tox) failed early / is far too slow. Build ONLY the PR longhorn binary with
# runner Go and overlay it on the stock v1.12.2 engine image (binary path
# /usr/local/bin/longhorn per package/Dockerfile). Run in background in
# parallel with apt+k3s install; wait before applying Longhorn.
ENGINE_BG_PID=""
if [ "$ARM" = "B" ]; then
  (
    set -x
    rm -rf /tmp/le
    git clone --depth 1 --branch fix-14931-frontend-shutdown-deadlock-clean https://github.com/Subhasis0007/longhorn-engine.git /tmp/le || exit 11
    cd /tmp/le || exit 12
    HEAD=$(git rev-parse HEAD); echo "engine HEAD=$HEAD"
    [ "$HEAD" = "d94334ca2e38df082d8eedfa666cbaa6759daf63" ] || exit 13
    go version || exit 14
    GOFLAGS=-mod=vendor GOTOOLCHAIN=auto CGO_ENABLED=0 go build -tags netgo -ldflags "-X main.Version=pr2210 -X main.GitCommit=$HEAD" -o /tmp/longhorn-pr . || exit 15
    ls -lh /tmp/longhorn-pr
    mkdir -p /tmp/engine-overlay && cp /tmp/longhorn-pr /tmp/engine-overlay/longhorn
    printf 'FROM docker.io/longhornio/longhorn-engine:v1.12.2\nCOPY longhorn /usr/local/bin/longhorn\n' > /tmp/engine-overlay/Dockerfile
    docker build -t docker.io/longhornio/longhorn-engine:pr2210 /tmp/engine-overlay || exit 16
    docker images docker.io/longhornio/longhorn-engine:pr2210
    echo ENGINE_BUILD_OK
  ) > /tmp/engine-build.log 2>&1 &
  ENGINE_BG_PID=$!
  emit "engine overlay build started bg pid=$ENGINE_BG_PID"
fi
uname -a; nproc; free -h; df -h /
sudo modprobe iscsi_tcp && echo "iscsi_tcp OK"
sudo apt-get update -qq
sudo apt-get install -y -qq --no-install-recommends open-iscsi nfs-common cryptsetup dmsetup > /tmp/apt.log 2>&1 || tail -20 /tmp/apt.log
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
# SPEED: plain kubectl (user kubeconfig) avoids sudo+k3s wrapper per poll
if kubectl get nodes >/dev/null 2>&1; then K="kubectl"; emit "using plain kubectl"; else emit "plain kubectl failed, keeping sudo k3s kubectl"; fi

stage k3s-ready
if [ "$ARM" = "B" ]; then
  echo "=== waiting PR #2210 engine overlay build ==="
  if ! wait "$ENGINE_BG_PID"; then
    emiterr "ENGINE OVERLAY BUILD FAILED"
    emit_tail "engine build log" tail -30 /tmp/engine-build.log
    tail -50 /tmp/engine-build.log; exit 2
  fi
  grep -q ENGINE_BUILD_OK /tmp/engine-build.log || { emiterr "ENGINE BUILD MARKER MISSING"; emit_tail "engine build log" tail -30 /tmp/engine-build.log; exit 2; }
  docker save docker.io/longhornio/longhorn-engine:pr2210 | sudo k3s ctr images import - || { emiterr "K3S CTR IMPORT FAILED"; exit 2; }
  sudo k3s ctr images ls | grep longhorn-engine || true
  emit "ENGINE OVERLAY IMPORTED docker.io/longhornio/longhorn-engine:pr2210"
  stage engine-imported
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
  sleep 2
done
$K -n longhorn-system get pods -o wide
if ! $K -n longhorn-system get pods -l app=longhorn-manager --no-headers 2>/dev/null | grep -q Running; then
  emiterr "LONGHORN MANAGER NOT RUNNING"
  emit_tail "longhorn pods" $K -n longhorn-system get pods --no-headers
  emit_tail "longhorn events" $K -n longhorn-system get events --sort-by=.lastTimestamp
  exit 5
fi
emit "LONGHORN MANAGER RUNNING"; stage longhorn-ready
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

make_pvc() {
  local name=$1
  $K apply -f - <<YAML
apiVersion: v1
kind: PersistentVolumeClaim
metadata: {name: $name}
spec:
  accessModes: [ReadWriteOnce]
  storageClassName: longhorn-1
  resources: {requests: {storage: 1Gi}}
YAML
}
make_pod() { # pod-name pvc-name
  $K apply -f - <<YAML
apiVersion: v1
kind: Pod
metadata: {name: $1}
spec:
  restartPolicy: Never
  containers: [{name: c, image: busybox:1.36, command: ["sh","-c","echo hello > /data/f; cat /data/f; sleep 300"],
    volumeMounts: [{name: v, mountPath: /data}]}]
  volumes: [{name: v, persistentVolumeClaim: {claimName: $2}}]
YAML
}
make_vol() { make_pvc "$1"; make_pod "$1-pod" "$1"; }

# ROOT CAUSE FIX: Longhorn volume/engine/replica names derive from the PV
# name (pvc-<uid>), NOT the PVC name. Grepping engines/pkill for the PVC
# name ("repro-N") never matches -> "engine CR never appeared", 0 valid.
# Resolve VOL from PVC spec.volumeName; engine is ${VOL}-e-0, replica ${VOL}-r-*.
VOL=""; ENGINE=""
resolve_vol() { # pvc-name; waits for binding
  local i
  for i in $(seq 1 60); do
    VOL=$($K get pvc "$1" -o jsonpath='{.spec.volumeName}' 2>/dev/null)
    [ -n "$VOL" ] && break; sleep 2
  done
  ENGINE="${VOL}-e-0"
  emit "pvc=$1 volume=$VOL engine=$ENGINE"
  [ -n "$VOL" ]
}
vol_state() { $K -n longhorn-system get volumes.longhorn.io "$VOL" -o jsonpath='{.status.state}/{.status.robustness}' 2>/dev/null; }
replica_state() { $K -n longhorn-system get replicas.longhorn.io -o jsonpath="{range .items[?(@.spec.volumeName=='$VOL')]}{.status.currentState}{end}" 2>/dev/null; }
wait_detached_healthy() { # timeout-secs
  # DETACH-UNKNOWN FIX: after replica/engine kill, robustness is often
  # detached/unknown or detached/degraded while replica process restarts.
  # Requiring detached/healthy timed out (90s) and forced slow recreate.
  # Accept detached/* once engine CR is gone AND replica is running again;
  # robustness unknown alone is not a faulted volume.
  local t=$1 i st rs
  for i in $(seq 1 $((t/2))); do
    st=$(vol_state)
    if [ "${st%%/*}" = "detached" ] && ! $K -n longhorn-system get engines.longhorn.io "$ENGINE" >/dev/null 2>&1; then
      [ "$st" = "detached/healthy" ] && return 0
      rs=$(replica_state)
      if [ "$rs" = "running" ]; then emit "detached accepted state=$st replica=$rs"; return 0; fi
    fi
    sleep 2
  done
  emit "wait_detached_healthy timeout state=$(vol_state) replica=$(replica_state)"
  return 1
}
recreate_volume() {
  emit "recreating volume (faulted/stuck) old=$VOL"
  $K delete pvc sanity --wait=true --timeout=180s >/dev/null 2>&1 || true
  make_pvc sanity >/dev/null
  resolve_vol sanity && wait_detached_healthy 180
}

echo "=== sanity normal attach ==="
make_vol sanity
resolve_vol sanity || { emiterr "SANITY PVC NEVER BOUND"; collect sanity-nobind; exit 3; }
$K wait --for=condition=Ready pod/sanity-pod --timeout=300s || { emiterr "SANITY ATTACH FAILED"; emit_tail "sanity pod" $K get pod sanity-pod -o wide; emit_tail "sanity events" $K get events --sort-by=.lastTimestamp; emit_tail "lh volumes" $K -n longhorn-system get volumes.longhorn.io,engines.longhorn.io,replicas.longhorn.io; $K describe pod sanity-pod; collect sanity-fail; exit 3; }
emit "SANITY ATTACH OK volume=$VOL engine=$ENGINE state=$(vol_state)"
$K logs sanity-pod || true
$K -n longhorn-system exec "$IM" -- sh -c "ps aux | grep -E '$VOL|iscsi' | grep -v grep" 2>/dev/null | head -20 || true
sudo iscsiadm -m session || true; lsblk
# SPEED: keep the sanity PVC/volume and reuse it every iteration (fresh
# engine CR + iSCSI login per attach; no re-provision/format/replica sync).
$K delete pod sanity-pod --wait=true --timeout=180s >/dev/null 2>&1 || true
wait_detached_healthy 120 || { emiterr "SANITY DETACH FAILED state=$(vol_state)"; collect sanity-detach-fail; exit 3; }
emit "SANITY DETACH OK (volume reused for iterations)"; stage sanity-done

echo "=== fault injection loop arm $ARM ==="
HANG=0; VALID=0; INVALID=0; CONSEC_INVALID=0; SESSION_SEEN=0
LOOP_START=$(date +%s)
delays=(0 125 250 375 500 625 750 875 1000 1125 1250 1375 1500 1750 2000 2500 3000 4000 0 250 500 750 1000 1250 1500 2000 125 375 625 875 1125 1375 1750 2500 0 500 1000 1500 2000 3000 250 750 1250 1750 2500 3500 500 1000)
delays=("${delays[@]:$START:$COUNT}")
PLANNED=${#delays[@]}
emit "iterations planned=$PLANNED volume=$VOL engine=$ENGINE"
for idx in "${!delays[@]}"; do
  i=$((START+idx+1)); d=${delays[$idx]}; pod="repro-pod-$i"
  iter_start=$(date +%s)
  echo "--- iter $i delay=${d}ms $(date -Is)"
  # health gate: never count an iteration on a faulted volume
  if ! wait_detached_healthy 90; then
    recreate_volume || { emiterr "RECREATE FAILED iter $i"; INVALID=$((INVALID+1)); break; }
  fi
  make_pod "$pod" sanity >/dev/null
  # wait for the exact engine CR (fast poll), max 90s
  seen=0
  for w in $(seq 1 450); do
    if $K -n longhorn-system get engines.longhorn.io "$ENGINE" >/dev/null 2>&1; then seen=1; break; fi
    sleep 0.2
  done
  if [ "$seen" != 1 ]; then
    INVALID=$((INVALID+1)); CONSEC_INVALID=$((CONSEC_INVALID+1))
    echo "iter $i INVALID engine $ENGINE never appeared"; emit "iter $i INVALID no engine $ENGINE state=$(vol_state)"
    emit_tail "engines" $K -n longhorn-system get engines.longhorn.io
    emit_tail "pod events" $K get events --sort-by=.lastTimestamp
    $K delete pod "$pod" --wait=true --timeout=60s >/dev/null 2>&1 || true
    [ "$CONSEC_INVALID" -ge 3 ] && { emiterr "3 consecutive invalid, aborting (fail-fast)"; break; }
    continue
  fi
  CONSEC_INVALID=0; VALID=$((VALID+1))
  # Trigger window: engine CR alone is too early (login is later). Wait
  # until volume attached (frontend up, CSI iSCSI login imminent), an
  # iSCSI session exists, or pod Running -- whichever first, max 60s.
  trigger="engine-only"
  for w in $(seq 1 300); do
    st=$(vol_state)
    case "$st" in attached/*) trigger="attached"; break;; esac
    if [ $((w % 5)) -eq 0 ]; then
      if sudo iscsiadm -m session 2>/dev/null | grep -qi "$VOL"; then trigger="session"; break; fi
      [ "$($K get pod "$pod" -o jsonpath='{.status.phase}' 2>/dev/null)" = "Running" ] && { trigger="running"; break; }
    fi
    sleep 0.2
  done
  if sudo iscsiadm -m session 2>/dev/null | grep -qi "$VOL"; then SESSION_SEEN=$((SESSION_SEEN+1)); fi
  echo "iter $i engine seen trigger=$trigger state=$(vol_state), sleeping ${d}ms"
  python3 -c "import time; time.sleep($d/1000)"
  # fault injection patterns use VOL (process args contain pvc-<uid> names)
  if [ $((i % 3)) -eq 0 ] || [ $((i % 4)) -eq 2 ]; then
    echo "killing replica process $VOL-r-*"
    $K -n longhorn-system exec "$IM" -- sh -c "pkill -9 -f '$VOL-r-' || true" >/dev/null 2>&1 || true
  fi
  if [ $((i % 3)) -eq 1 ] || [ $((i % 4)) -eq 2 ]; then
    echo "SIGINT engine process $ENGINE"
    $K -n longhorn-system exec "$IM" -- sh -c "pkill -INT -f '$ENGINE' || pkill -INT -f '$VOL-e-' || true" >/dev/null 2>&1 || true
  fi
  start=$(date +%s)
  $K delete pod "$pod" --wait=false >/dev/null 2>&1
  outcome="clean"; detached=0
  for s in $(seq 1 160); do
    if ps -eLo stat,comm | awk '$1 ~ /^D/ && $2=="iscsid"{f=1} END{exit !f}'; then
      echo "!!! iscsid D STATE iter $i"; emiterr "ISCSID D STATE iter $i"
      collect "hang-iter-$i"; outcome="hang"; HANG=1
      for r in $(seq 1 14); do sleep 5; ps -eLo pid,stat,wchan:32,comm | grep iscsid || true; done
      collect "hang-iter-$i-after"; break
    fi
    if [ $((s % 2)) -eq 0 ] && ! $K -n longhorn-system get engines.longhorn.io "$ENGINE" >/dev/null 2>&1 \
       && [ "$(vol_state | cut -d/ -f1)" = "detached" ]; then detached=1; break; fi
    sleep 0.5
  done
  dur=$(( $(date +%s) - start ))
  if [ "$outcome" = clean ] && [ "$detached" != 1 ]; then
    echo "!!! detach timeout iter $i dur=${dur}s state=$(vol_state)"; emiterr "DETACH TIMEOUT iter $i dur=${dur}s"
    collect "timeout-iter-$i"; outcome="hang"; HANG=1
  elif [ "$outcome" = clean ] && [ "$dur" -ge 40 ]; then
    echo "!!! 45s-class stall iter $i dur=${dur}s"; emiterr "STALL iter $i dur=${dur}s"
    collect "stall-iter-$i"; outcome="hang"; HANG=1
  fi
  echo "iter $i outcome=$outcome detach=${dur}s total=$(( $(date +%s)-iter_start ))s"
  emit "iter $i delay=${d}ms trigger=$trigger outcome=$outcome detach=${dur}s state=$(vol_state) valid=$VALID/$PLANNED"
  [ "$HANG" -eq 1 ] && break
  $K delete pod "$pod" --wait=true --timeout=60s >/dev/null 2>&1 || true
done

ELAPSED=$(( $(date +%s) - LOOP_START ))
echo "=== RESULT arm=$ARM hang=$HANG valid=$VALID/$PLANNED invalid=$INVALID session_seen=$SESSION_SEEN loop=${ELAPSED}s $(date -Is) ==="
emit "RESULT arm=$ARM hang=$HANG valid_iterations=$VALID planned=$PLANNED invalid=$INVALID session_seen=$SESSION_SEEN loop_seconds=$ELAPSED total_seconds=$(( $(date +%s)-T0 ))"
collect final
# A run with invalid iterations is NOT proof: exit 8, distinct from no-hang.
if [ "$VALID" -lt "$PLANNED" ] && [ "$HANG" -eq 0 ]; then echo "INVALID RUN valid=$VALID/$PLANNED"; exit 8; fi
if [ "$ARM" = "A" ]; then [ "$HANG" -eq 1 ] && echo "ARM A BUG REPRODUCED" && exit 0 || { echo "ARM A NO HANG OBSERVED"; exit 1; }; fi
if [ "$ARM" = "B" ]; then [ "$HANG" -eq 0 ] && echo "ARM B CLEAN" && exit 0 || { echo "ARM B HANG OBSERVED"; exit 1; }; fi
