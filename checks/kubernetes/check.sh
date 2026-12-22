#!/usr/bin/env bash
# checks/kubernetes/check.sh - Kubernetes 集群健康巡检
#
# 用法:
#   ./checks/kubernetes/check.sh              巡检 clusters.conf 中的全部集群
#   ./checks/kubernetes/check.sh k3s          只巡检指定 context(可多个)
#   ./checks/kubernetes/check.sh k3s-node-3   只巡检已登记的成员节点
#
# 退出码: 0 = 全部通过; 1 = 存在 WARN; 2 = 存在 FAIL 或集群不可达
set -u

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
CLUSTERS_FILE="$SCRIPT_DIR/clusters.conf"
[ "${1:-}" = "--format=jsonl" ] && { shift; exec "$SCRIPT_DIR/../../lib/check-jsonl.sh" kubernetes "$0" "$@"; }
. "$SCRIPT_DIR/../../lib/check-output.sh"

# ---- 阈值(可用环境变量覆盖) ----
KUBE_TIMEOUT="${KUBE_TIMEOUT:-10s}"       # 每次 kubectl 请求超时
EVENT_WARN_COUNT="${EVENT_WARN_COUNT:-5}" # 当前 Warning 事件对象数超过该值告警

if [ -t 1 ]; then
  C_RED=$'\033[31m'; C_YEL=$'\033[33m'; C_GRN=$'\033[32m'; C_DIM=$'\033[2m'; C_RST=$'\033[0m'
else
  C_RED=""; C_YEL=""; C_GRN=""; C_DIM=""; C_RST=""
fi

WORST=0   # 0 ok, 1 warn, 2 fail
bump() { [ "$1" -gt "$WORST" ] && WORST="$1"; return 0; }

mark() { nestwatch_mark 12 "$@"; }

kc() { kubectl --context "$CTX" --request-timeout="$KUBE_TIMEOUT" "$@"; }

location_of() {
  awk -F'\t' -v c="$1" '$1 == c {print $2}' "$CLUSTERS_FILE"
}

check_node() {
  local target="$1" node_json condition state level
  CTX="$2"
  nestwatch_target_start "$target" " ($(location_of "$target"))"
  if ! node_json="$(kc get node "$target" -o json 2>/dev/null)"; then
    mark 2 "node" "无法读取 $CTX 中的节点 $target" "node" "collector_error"
    return
  fi
  if ! printf '%s\n' "$node_json" | jq -e --arg node "$target" '
    .status.conditions as $conditions |
    .metadata.name == $node and
    ($conditions | type == "array") and
    all($conditions[]; (.type | type == "string") and
      (.status == "True" or .status == "False" or .status == "Unknown")) and
    all(["Ready", "MemoryPressure", "DiskPressure", "PIDPressure"][];
      . as $type | [$conditions[] | select(.type == $type)] | length == 1) and
    (.spec.unschedulable == null or (.spec.unschedulable | type == "boolean"))
  ' >/dev/null 2>&1; then
    mark 2 "node" "节点响应缺少有效的 Ready/压力条件" "node" "invalid_output"
    return
  fi
  while IFS=$'\t' read -r condition state; do
    level=0
    case "$condition:$state" in
      Ready:True) ;;
      Ready:*) level=2 ;;
      *:False) ;;
      *) level=1 ;;
    esac
    mark "$level" "$condition" "$state" "$condition"
  done < <(printf '%s\n' "$node_json" | jq -r '.status.conditions[] |
    select(.type == "Ready" or .type == "MemoryPressure" or .type == "DiskPressure" or
      .type == "PIDPressure" or .type == "NetworkUnavailable") | [.type, .status] | @tsv')
  if [ "$(printf '%s\n' "$node_json" | jq -r '.spec.unschedulable == true')" = true ]; then
    printf '  调度已封锁；不改变节点 Ready/压力健康判定\n'
  fi
}

check_cluster() {
  local ctx="$1" loc
  CTX="$ctx"
  loc="$(location_of "$ctx")"
  [ -n "$loc" ] && loc=" ($loc)"
  nestwatch_target_start "$ctx" "$loc"

  # api 可达性 + 版本
  local sver
  if ! sver="$(kc version -o json 2>/dev/null \
      | awk -F'"' '/"serverVersion"/{f=1} f&&/"gitVersion"/{print $4; exit}')" || [ -z "$sver" ]; then
    mark 2 "api" "无法连接 apiserver" "api" "collector_error"
    return
  fi
  mark 0 "api" "server ${sver:-unknown}"

  # 节点状态
  local nodes
  nodes="$(kc get nodes --no-headers 2>/dev/null)"
  local total ready notready cordoned
  total="$(printf '%s\n' "$nodes" | grep -c .)"
  ready="$(printf '%s\n' "$nodes" | awk '$2 ~ /^Ready/' | grep -c . || true)"
  notready="$(printf '%s\n' "$nodes" | awk '$2 !~ /^Ready/ {print $1}' | paste -sd, -)"
  cordoned="$(printf '%s\n' "$nodes" | awk '$2 ~ /SchedulingDisabled/ {print $1}' | paste -sd, -)"
  if [ -n "$notready" ]; then
    mark 2 "nodes" "${ready}/${total} Ready, 异常: $notready"
  else
    mark 0 "nodes" "${ready}/${total} Ready${cordoned:+, 已封锁: $cordoned}"
  fi

  # 节点压力
  local cond pressured
  cond="$(kc get nodes -o jsonpath='{range .items[*]}{.metadata.name}{" "}{range .status.conditions[*]}{.type}={.status} {end}{"\n"}{end}' 2>/dev/null)"
  pressured="$(printf '%s\n' "$cond" | awk '{n=$1; for(i=2;i<=NF;i++){split($i,a,"="); if((a[1]=="MemoryPressure"||a[1]=="DiskPressure"||a[1]=="PIDPressure")&&a[2]=="True") print n":"a[1]}}' | paste -sd, -)"
  [ -n "$pressured" ] && mark 1 "pressure" "$pressured" || mark 0 "pressure" "无内存/磁盘/PID 压力"

  # ---- k3s 专属检查 ----
  case "$sver" in
    *k3s*)
      # /readyz 详细输出(k3s 嵌入式 etcd 时也含 etcd 健康项)
      local readyz bad
      if ! readyz="$(kc get --raw='/readyz?verbose' 2>/dev/null)"; then
        mark 2 "readyz" "apiserver /readyz 未通过"
      else
        bad="$(printf '%s\n' "$readyz" | awk '/^\[-/{printf "%s ", $0}')"
        if [ -n "$bad" ]; then
          mark 2 "readyz" "$bad"
        else
          local note=""
          printf '%s\n' "$readyz" | grep -q '^\[+\]etcd ok' && note=" (含 etcd)"
          mark 0 "readyz" "全部通过${note}"
        fi
      fi

      # etcd voter(嵌入式 etcd 模式才有该 condition)
      if printf '%s\n' "$cond" | grep -q 'EtcdIsVoter='; then
        local voters novoters
        voters="$(printf '%s\n' "$cond" | awk '/EtcdIsVoter=True/' | grep -c . || true)"
        novoters="$(printf '%s\n' "$cond" | awk '/EtcdIsVoter=False/{print $1}' | paste -sd, -)"
        [ -n "$novoters" ] \
          && mark 1 "etcd" "$voters 个 voter, 非 voter: $novoters" \
          || mark 0 "etcd" "$voters 个 voter, 集群正常"
      fi

      # k3s HelmChart addons(traefik 等)
      local charts failed_charts
      charts="$(kc -n kube-system get helmcharts.helm.cattle.io -o jsonpath='{range .items[*]}{.metadata.name} {range .status.conditions[*]}{.type}={.status} {end}{"\n"}{end}' 2>/dev/null)"
      if [ -n "$charts" ]; then
        failed_charts="$(printf '%s\n' "$charts" | awk '/Failed=True/{print $1}' | paste -sd, -)"
        [ -n "$failed_charts" ] \
          && mark 1 "addons" "HelmChart 失败: $failed_charts" \
          || mark 0 "addons" "HelmChart 正常 ($(printf '%s\n' "$charts" | grep -c . || true) 个)"
      fi
      ;;
  esac

  # Argo CD GitOps 收敛状态（未安装 Application CRD 时跳过）
  local apps app_total app_degraded app_attention
  apps="$(kc -n argocd get applications.argoproj.io \
    -o jsonpath='{range .items[*]}{.metadata.name}{" "}{.status.sync.status}{" "}{.status.health.status}{"\n"}{end}' 2>/dev/null)"
  if [ -n "$apps" ]; then
    app_total="$(printf '%s\n' "$apps" | grep -c .)"
    app_degraded="$(printf '%s\n' "$apps" | awk '$3=="Degraded"||$3=="Missing"{printf "%s(%s/%s) ", $1, $2, $3}')"
    app_attention="$(printf '%s\n' "$apps" | awk '$2!="Synced"||$3!="Healthy"{printf "%s(%s/%s) ", $1, $2, $3}')"
    if [ -n "$app_degraded" ]; then
      mark 2 "gitops" "异常: $app_degraded"
    elif [ -n "$app_attention" ]; then
      mark 1 "gitops" "未收敛: $app_attention"
    else
      mark 0 "gitops" "$app_total 个 Argo CD Application 全部 Synced/Healthy"
    fi
  fi

  # Pod 状态
  local pods
  pods="$(kc get pods -A --no-headers 2>/dev/null)"
  local bad_fail bad_warn recent_restart
  bad_fail="$(printf '%s\n' "$pods" | awk '$4 ~ /CrashLoopBackOff|ImagePullBackOff|ErrImagePull|Error|Failed|OOMKilled/ {printf "%s/%s(%s) ", $1, $2, $4}')"
  bad_warn="$(printf '%s\n' "$pods" | awk '$4 !~ /Running|Completed|Succeeded/ && $4 !~ /CrashLoopBackOff|ImagePullBackOff|ErrImagePull|Error|Failed|OOMKilled/ {printf "%s/%s(%s) ", $1, $2, $4}')"
  # 24h 内发生过重启(格式 "5 (12h ago)", 天级以上不算)
  recent_restart="$(printf '%s\n' "$pods" | awk '$5 ~ /\([0-9]+[smh]/ {printf "%s/%s(%s) ", $1, $2, $5}')"
  if   [ -n "$bad_fail" ]; then mark 2 "pods" "异常: $bad_fail"
  elif [ -n "$bad_warn" ]; then mark 1 "pods" "待关注: $bad_warn"
  else mark 0 "pods" "$(printf '%s\n' "$pods" | grep -c .) 个全部正常"; fi
  [ -n "$recent_restart" ] && mark 1 "restarts" "24h 内重启: $recent_restart"

  # PVC
  local pvc unbound
  pvc="$(kc get pvc -A --no-headers 2>/dev/null)"
  if [ -n "$pvc" ]; then
    unbound="$(printf '%s\n' "$pvc" | awk '$3!="Bound" {printf "%s/%s(%s) ", $1, $2, $3}')"
    [ -n "$unbound" ] \
      && mark 1 "pvc" "未绑定: $unbound" \
      || mark 0 "pvc" "$(printf '%s\n' "$pvc" | grep -c .) 个全部 Bound"
  fi

  # 统计 API 当前保留的事件对象，不把同一对象的重复次数累加。
  local events ecount level=0
  if ! [[ "$EVENT_WARN_COUNT" =~ ^[0-9]{1,9}$ ]]; then
    mark 2 "events" "EVENT_WARN_COUNT 必须为 0 到 999999999 的整数" "events" "collector_error"
  elif ! events="$(kc get events -A --field-selector type=Warning --no-headers 2>/dev/null)"; then
    mark 2 "events" "无法查询 Warning 事件" "events" "collector_error"
  else
    ecount="$(printf '%s\n' "$events" | grep -c . || true)"
    if [ "$ecount" -gt "$EVENT_WARN_COUNT" ]; then level=1; fi
    mark "$level" "events" "当前有 $ecount 条 Warning，告警阈值 $EVENT_WARN_COUNT"
    if [ "$ecount" -gt 0 ]; then
      printf '%s\n' "$events" | head -5 | while IFS= read -r line; do
        printf '    %s%s%s\n' "${C_DIM}" "$line" "${C_RST}"
      done
    fi
  fi
}

main() {
  local ctxs=()
  if [ "$#" -gt 0 ]; then
    ctxs=("$@")
  else
    [ -f "$CLUSTERS_FILE" ] || { echo "缺少 $CLUSTERS_FILE"; exit 2; }
    while IFS=$'\t' read -r c _; do
      case "$c" in ''|\#*) continue;; esac
      ctxs+=("$c")
    done < "$CLUSTERS_FILE"
  fi

  echo "Kubernetes 巡检 $(date '+%Y-%m-%d %H:%M:%S')"
  local c context
  for c in "${ctxs[@]}"; do
    context="$(awk -F'\t' -v target="$c" '$1 == target {print $3}' "$CLUSTERS_FILE")"
    if [ -n "$context" ]; then check_node "$c" "$context"; else check_cluster "$c"; fi
    nestwatch_target_end "$c"
  done

  echo
  case "$WORST" in
    2) printf '%b\n' "${C_RED}结果: 存在 FAIL${C_RST}" ;;
    1) printf '%b\n' "${C_YEL}结果: 存在 WARN${C_RST}" ;;
    *) printf '%b\n' "${C_GRN}结果: 全部正常${C_RST}" ;;
  esac
  return "$WORST"
}

main "$@"
